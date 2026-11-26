import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, existsSync, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMissing, removeFile, syncParent } from '../apps/server/src/security/durable-file.ts'
import { vaultEnvelopeSchema, vaultFileLimit } from '../apps/server/src/security/vault-records.ts'

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

function withFile(path, read) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new Error('backup_file_invalid')
    return read(fd, info)
  } finally {
    closeSync(fd)
  }
}

function readSmall(path, limit, mode) {
  return withFile(path, (fd, info) => {
    if (info.size > limit || (mode !== undefined && (info.mode & 0o7777) !== mode)) throw new Error('backup_file_invalid')
    const bytes = readFileSync(fd)
    if (bytes.length > limit) throw new Error('backup_file_invalid')
    return bytes
  })
}

function readVault(path) {
  const bytes = readSmall(path, vaultFileLimit, 0o600)
  if (!vaultEnvelopeSchema.safeParse(JSON.parse(bytes.toString('utf8'))).success) throw new Error('backup_vault_invalid')
  return bytes
}

function digestSQLite(path) {
  return withFile(path, (fd) => {
    const hash = createHash('sha256')
    const bytes = Buffer.alloc(1024 * 1024)
    let size = readSync(fd, bytes)
    if (size < 100 || bytes.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0' || bytes[18] !== 1 || bytes[19] !== 1) {
      throw new Error('backup_database_invalid')
    }
    while (size > 0) {
      hash.update(bytes.subarray(0, size))
      size = readSync(fd, bytes)
    }
    return hash.digest('hex')
  })
}

function writeDurable(path, bytes, owner) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    if (owner && (process.getuid() !== owner.uid || process.getgid() !== owner.gid)) fchownSync(fd, owner.uid, owner.gid)
    fchmodSync(fd, 0o600)
    writeFileSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function publish(path, bytes, owner) {
  const staging = path + '.' + randomUUID()
  try {
    writeDurable(staging, bytes, owner)
    renameSync(staging, path)
    syncParent(path)
  } finally {
    removeFile(staging)
  }
}

function privateFolder(path) {
  mkdirSync(path, { mode: 0o700, recursive: true })
  const info = lstatSync(path)
  if (!info.isDirectory() || (info.mode & 0o077)) throw new Error('backup_directory_not_private')
  return realpathSync(path)
}

function compareDirectories(sqlite, ciphertext) {
  if (sqlite === ciphertext || sqlite.startsWith(ciphertext + '/') || ciphertext.startsWith(sqlite + '/')) {
    throw new Error('backup_directories_must_be_separate')
  }
}

function pairManifest(snapshot, vault, sqliteHash, vaultHash) {
  return JSON.stringify({ version: 1, sqlite: { name: basename(snapshot), sha256: sqliteHash },
    ciphertext: { name: basename(vault), sha256: vaultHash } }) + '\n'
}

function pair(directory, snapshot, source, before) {
  const vaultDirectory = privateFolder(directory)
  compareDirectories(realpathSync(dirname(snapshot)), vaultDirectory)
  const bytes = readVault(source)
  const vaultHash = digest(bytes)
  if (vaultHash !== before) throw new Error('vault_changed_during_backup')
  const vault = join(vaultDirectory, basename(snapshot, '.sqlite') + '.enc')
  const manifest = vault + '.manifest.json'
  const sqlitePath = realpathSync(snapshot)
  const sqliteHash = digestSQLite(sqlitePath)
  fsyncFile(sqlitePath)
  syncParent(sqlitePath)
  publish(vault, bytes)
  publish(manifest, pairManifest(snapshot, vault, sqliteHash, vaultHash))
  process.stdout.write(manifest + '\n')
}

function fsyncFile(path) {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function readPair(manifestPath, sqliteDirectory) {
  const manifest = readSmall(manifestPath, 8192).toString('utf8')
  const { version, sqlite, ciphertext } = JSON.parse(manifest)
  if (version !== 1 || !/^hachimi-[A-Za-z0-9-]+\.sqlite$/u.test(sqlite?.name)
    || ciphertext?.name !== sqlite.name.replace(/\.sqlite$/u, '.enc')
    || ![sqlite.sha256, ciphertext.sha256].every((hash) => /^[a-f0-9]{64}$/u.test(hash))) throw new Error('backup_manifest_invalid')
  const vaultDirectory = realpathSync(dirname(manifestPath))
  const directory = realpathSync(sqliteDirectory)
  compareDirectories(directory, vaultDirectory)
  const snapshot = join(directory, sqlite.name)
  const vaultBytes = readVault(join(vaultDirectory, ciphertext.name))
  if (digestSQLite(snapshot) !== sqlite.sha256 || digest(vaultBytes) !== ciphertext.sha256) throw new Error('backup_digest_mismatch')
  return { snapshot, sqliteHash: sqlite.sha256, vaultBytes, identity: digest(manifest) }
}

function stageDatabase(snapshot, database, expected, owner) {
  copyFileSync(snapshot, database, constants.COPYFILE_EXCL)
  const fd = openSync(database, 'r')
  try {
    if (process.getuid() !== owner.uid || process.getgid() !== owner.gid) fchownSync(fd, owner.uid, owner.gid)
    fchmodSync(fd, 0o600)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  if (digestSQLite(database) !== expected) throw new Error('backup_digest_mismatch')
}

function restore(database, directory, manifest, sqliteDirectory) {
  const { snapshot, sqliteHash, vaultBytes, identity } = readPair(manifest, sqliteDirectory)
  const databasePath = resolve(database)
  const vault = join(directory, 'vault.enc')
  const pending = join(directory, 'vault-restore.pending')
  const complete = join(directory, 'vault-restore.complete')
  const owner = existsSync(databasePath) ? lstatSync(databasePath) : lstatSync(dirname(databasePath))
  if (owner.isSymbolicLink()) throw new Error('restore_target_invalid')
  if (existsSync(pending) && readSmall(pending, 64, 0o600).toString('utf8') !== identity) throw new Error('different_restore_incomplete')
  const staged = databasePath + '.restore.' + identity
  try {
    removeFile(staged)
    stageDatabase(snapshot, staged, sqliteHash, owner)
    if (!existsSync(pending)) publish(pending, Buffer.from(identity), owner)
    for (const suffix of ['-wal', '-shm', '-journal']) removeFile(databasePath + suffix)
    renameSync(staged, databasePath)
    syncParent(databasePath)
    publish(vault, vaultBytes, owner)
    publish(complete, Buffer.from(identity), owner)
    unlinkSync(pending)
    syncParent(pending)
  } finally {
    removeFile(staged)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2)
  try {
    if (mode === 'hash') process.stdout.write(digest(readVault(args[0])) + '\n')
    else if (mode === 'pair') pair(...args)
    else if (mode === 'restore') restore(args[0], realpathSync(args[1]), args[2], args[3])
    else if (mode === 'snapshot') {
      process.stdout.write(readPair(args[0], args[1]).snapshot + '\n')
    } else throw new Error('backup_arguments_invalid')
  } catch (error) {
    if (isMissing(error)) process.stderr.write('backup_file_missing\n')
    else process.stderr.write(error.message + '\n')
    process.exitCode = 1
  }
}
