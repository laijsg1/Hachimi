import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { agyCliDir } from './router-credentials.ts'
import { workerSessionId } from './worker-cache-scope.ts'

export const storedFile = z.strictObject({ name: z.string(), dev: z.string(), ino: z.string(), digest: z.string() })
export const manifestSchema = z.strictObject({
  format: z.literal(1), homeScope: z.uuid(), chainId: z.uuid(), sessionId: z.string(),
  epoch: z.uuid(), account: z.uuid(), credential: z.string(), fence: z.int(), files: z.array(storedFile),
})
export type FileIdentity = z.infer<typeof storedFile>

const anchorSchema = z.strictObject({
  format: z.literal(1),
  account: z.uuid(),
  hmacKey: z.string().regex(/^[a-f0-9]{64}$/u),
})
export const anchorFileName = '.cache-anchor.json'

export const isAbsent = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT'

export async function directory(path: string, create = false, seal = false) {
  if (create) await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  })
  const info = await lstat(path)
  if (!info.isDirectory() || await realpath(path) !== path || info.uid !== process.getuid?.() || (!seal && (info.mode & 0o077))) {
    throw new Error('session_cache_directory_invalid')
  }
  if (seal && (info.mode & 0o077)) await chmod(path, 0o700)
}

export async function fileIdentity(path: string, name: string, seal = false): Promise<FileIdentity> {
  const expected = await lstat(path, { bigint: true })
  if (!expected.isFile() || expected.nlink !== 1n || expected.uid !== BigInt(process.getuid?.() ?? -1)
    || (!seal && (expected.mode & 0o077n)) || await realpath(path) !== path) throw new Error('session_cache_file_invalid')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await handle.stat({ bigint: true })
    if (current.dev !== expected.dev || current.ino !== expected.ino || current.nlink !== 1n) {
      throw new Error('session_cache_file_changed')
    }
    if (seal) await handle.chmod(0o600)
    const digest = createHash('sha256')
    for await (const bytes of handle.createReadStream({ autoClose: false })) digest.update(bytes)
    return { name, dev: current.dev.toString(), ino: current.ino.toString(), digest: digest.digest('hex') }
  } finally {
    await handle.close()
  }
}

export function storagePaths(home: string, id: string, fake: boolean) {
  const session = workerSessionId(id)
  return [
    { dir: join(agyCliDir(home), 'conversations'), files: [session + '.db', session + '.db-wal', session + '.db-shm', session + '.db-journal'] },
    ...(fake ? [{ dir: join(home, '.fake-agy', 'sessions'), files: [session + '.json'] }] : []),
  ]
}

async function writeAnchor(root: string) {
  const anchor = {
    format: 1 as const,
    account: randomUUID(),
    hmacKey: randomBytes(32).toString('hex'),
  }
  const anchorPath = join(root, anchorFileName)
  const temp = join(root, anchorFileName + '.' + randomUUID())
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    await handle.writeFile(JSON.stringify(anchor), 'utf8')
    await handle.chmod(0o600)
  } finally {
    await handle.close()
  }
  try {
    await rename(temp, anchorPath)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  return { account: anchor.account, key: Buffer.from(anchor.hmacKey, 'hex') }
}

async function readVerifiedAnchor(root: string) {
  const anchorPath = join(root, anchorFileName)
  const expected = await lstat(anchorPath, { bigint: true })
  if (!expected.isFile() || expected.nlink !== 1n || expected.uid !== BigInt(process.getuid?.() ?? -1)
    || (expected.mode & 0o077n) !== 0n || await realpath(anchorPath) !== anchorPath) {
    throw new Error('session_cache_anchor_invalid')
  }
  const handle = await open(anchorPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await handle.stat({ bigint: true })
    if (current.dev !== expected.dev || current.ino !== expected.ino || current.nlink !== 1n) {
      throw new Error('session_cache_anchor_changed')
    }
    const raw = await handle.readFile('utf8')
    const parsed = anchorSchema.parse(JSON.parse(raw))
    return { account: parsed.account, key: Buffer.from(parsed.hmacKey, 'hex') }
  } finally {
    await handle.close()
  }
}

export async function loadCacheAnchor(root: string) {
  await directory(root, true)
  try {
    const existing = await readVerifiedAnchor(root)
    return { ...existing, rotated: false }
  } catch (error) {
    if (isAbsent(error)) return { ...(await writeAnchor(root)), rotated: false }
    await rm(join(root, anchorFileName), { force: true })
    return { ...(await writeAnchor(root)), rotated: true }
  }
}

export async function rotateCacheAnchor(root: string) {
  await directory(root, true)
  await rm(join(root, anchorFileName), { force: true })
  return writeAnchor(root)
}

export async function verifyStoredManifest(saved: string, expected: {
  homeScope: string; chainId: string; sessionId: string; epoch: string; account: string; credential: string; fence?: number
}, fake: boolean) {
  await directory(saved)
  const receiptPath = join(saved, 'manifest.json')
  await fileIdentity(receiptPath, 'manifest.json')
  const receipt = manifestSchema.parse(JSON.parse(await readFile(receiptPath, 'utf8')))
  if (receipt.homeScope !== expected.homeScope || receipt.chainId !== expected.chainId
    || receipt.sessionId !== expected.sessionId || receipt.epoch !== expected.epoch
    || receipt.account !== expected.account || receipt.credential !== expected.credential
    || (expected.fence !== undefined && receipt.fence >= expected.fence)) {
    throw new Error('session_cache_owner_mismatch')
  }
  const session = workerSessionId(expected.sessionId)
  const allowedFiles = [
    session + '.db', session + '.db-wal', session + '.db-shm', session + '.db-journal',
    ...(fake ? [session + '.json'] : []),
  ]
  const requiredFile = session + (fake ? '.json' : '.db')
  if (receipt.files.some(({ name }) => !allowedFiles.includes(name))
    || !receipt.files.some(({ name }) => name === requiredFile)
    || new Set(receipt.files.map(({ name }) => name)).size !== receipt.files.length
    || (await readdir(saved)).length !== receipt.files.length + 1) {
    throw new Error('session_cache_manifest_invalid')
  }
  for (const entry of receipt.files) {
    const actual = await fileIdentity(join(saved, entry.name), entry.name)
    if (JSON.stringify(entry) !== JSON.stringify(actual)) throw new Error('session_cache_anchor_changed')
  }
  return receipt
}
