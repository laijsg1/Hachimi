import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { agyCliDir, privateToken, routerTokenName } from './router-credentials.ts'
import { workerSessionId } from './worker-cache-scope.ts'
import type { RouterCacheScope } from './router-cache-scope.ts'
import type { WorkerActivation } from './worker-cache-scope.ts'

const storedFile = z.strictObject({ name: z.string(), dev: z.string(), ino: z.string(), digest: z.string() })
const manifest = z.strictObject({
  format: z.literal(1), homeScope: z.uuid(), chainId: z.uuid(), sessionId: z.string(),
  epoch: z.uuid(), account: z.uuid(), credential: z.string(), fence: z.int(), files: z.array(storedFile),
})
type FileIdentity = z.infer<typeof storedFile>
const absent = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT'

async function directory(path: string, create = false) {
  if (create) await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  })
  const info = await lstat(path)
  if (!info.isDirectory() || await realpath(path) !== path || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error('session_cache_directory_invalid')
  }
}

async function fileIdentity(path: string, name: string, seal = false): Promise<FileIdentity> {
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

function storagePaths(home: string, id: string, fake: boolean) {
  const session = workerSessionId(id)
  return [
    { dir: join(agyCliDir(home), 'conversations'), files: [session + '.db', session + '.db-wal', session + '.db-shm', session + '.db-journal'] },
    ...(fake ? [{ dir: join(home, '.fake-agy', 'sessions'), files: [session + '.json'] }] : []),
  ]
}

export function createSessionCache(root: string, flatRuntime?: string) {
  const key = randomBytes(32)
  let account = randomUUID()
  const active = new Set<string>()
  const store = flatRuntime ? root : join(root, 'store')
  const run = join(root, 'run')

  async function init() {
    await directory(root, true)
    if (!flatRuntime) await Promise.all([directory(store, true), directory(run, true)])
  }

  return {
    root,
    async temporary() {
      await init()
      return mkdtemp(join(run, 'router-ephemeral-'))
    },
    async credential(sourceHome: string | undefined, fake: boolean, authGeneration?: string) {
      if (fake) return { account, credential: createHmac('sha256', key).update(account).digest('hex'), reusable: true }
      if (sourceHome) {
        try {
          const home = await realpath(sourceHome)
          const token = join(home, '.gemini', 'antigravity-cli', routerTokenName)
          const expected = privateToken(token)
          const file = await open(token, constants.O_RDONLY | constants.O_NOFOLLOW)
          try {
            const current = await file.stat()
            if (expected.dev !== current.dev || expected.ino !== current.ino || expected.uid !== current.uid) throw new Error('credential_changed')
            const bytes = await file.readFile()
            try {
              if (bytes.length !== expected.size) throw new Error('credential_changed')
              return { account, credential: createHmac('sha256', key).update(bytes).digest('hex'), reusable: true }
            } finally { bytes.fill(0) }
          } finally { await file.close() }
        } catch (error) {
          if (!absent(error)) throw error
        }
        if (process.platform === 'darwin' && authGeneration) {
          const keychains = await lstat(join(await realpath(sourceHome), 'Library', 'Keychains')).catch(() => undefined)
          if (keychains?.isDirectory()) {
            return { account, credential: createHmac('sha256', key).update('darwin-keychain:' + account + ':' + authGeneration).digest('hex'), reusable: true }
          }
        }
      }
      return { account, credential: 'anonymous', reusable: false }
    },
    async purge(homeScope?: string) {
      await init()
      if (homeScope) {
        const scope = z.uuid().parse(homeScope)
        if (active.has(scope)) throw new Error('session_cache_active')
        await rm(join(store, scope), { recursive: true, force: true })
        return
      }
      if (active.size) throw new Error('session_cache_active')
      account = randomUUID()
      if (flatRuntime) await Promise.all((await readdir(flatRuntime)).filter((entry) => entry.startsWith('router-home-'))
        .map((entry) => rm(join(flatRuntime, entry), { recursive: true, force: true })))
      await Promise.all((flatRuntime ? [store] : [store, run]).map(async (parent) => {
        await Promise.all((await readdir(parent)).map((entry) => rm(join(parent, entry), { recursive: true, force: true })))
      }))
    },
    async activate(scope: WorkerActivation | RouterCacheScope, fake: boolean) {
      const id = z.uuid().parse(scope.homeScope)
      const ownerId = scope.role === 'router' ? scope.routerId : scope.chainId
      if (active.has(id)) throw new Error('session_cache_active')
      active.add(id)
      const runDirectory = flatRuntime ? join(flatRuntime, 'router-home-' + id) : join(run, id)
      const home = flatRuntime ? runDirectory : join(runDirectory, 'home')
      const saved = join(store, id)
      let activated = false
      try {
        await init()
        await mkdir(runDirectory, { mode: 0o700 })
        activated = true
        if (!flatRuntime) await mkdir(home, { mode: 0o700 })
        if (scope.sessionId) {
          await directory(saved)
          const receiptPath = join(saved, 'manifest.json')
          await fileIdentity(receiptPath, 'manifest.json')
          const receipt = manifest.parse(JSON.parse(await readFile(receiptPath, 'utf8')))
          if (receipt.homeScope !== id || receipt.chainId !== ownerId || receipt.sessionId !== scope.sessionId
            || receipt.epoch !== scope.epoch || receipt.account !== scope.account || receipt.credential !== scope.credential
            || receipt.fence >= scope.fence) throw new Error('session_cache_owner_mismatch')
          const expected = storagePaths(home, scope.sessionId, fake)
          const files = expected.flatMap(({ files }) => files)
          if (receipt.files.some(({ name }) => !files.includes(name)) || new Set(receipt.files.map(({ name }) => name)).size !== receipt.files.length
            || (await readdir(saved)).length !== receipt.files.length + 1) throw new Error('session_cache_manifest_invalid')
          for (const entry of receipt.files) {
            const source = join(saved, entry.name)
            const actual = await fileIdentity(source, entry.name)
            if (JSON.stringify(entry) !== JSON.stringify(actual)) throw new Error('session_cache_anchor_changed')
            const target = expected.find(({ files }) => files.includes(entry.name))!.dir
            await mkdir(target, { recursive: true, mode: 0o700 })
            await rename(source, join(target, entry.name))
          }
          await rm(saved, { recursive: true })
        } else if (await lstat(saved).then(() => true, (error: unknown) => {
          if (absent(error)) return false
          throw error
        })) throw new Error('session_cache_scope_already_used')
      } catch (error) {
        try {
          if (activated) await rm(runDirectory, { recursive: true, force: true })
        } finally { active.delete(id) }
        throw error
      }

      return {
        home,
        async finish(sessionId?: string) {
          try {
            if (!sessionId) return false
            const paths = storagePaths(home, sessionId, fake)
            await mkdir(saved, { mode: 0o700 })
            const files: FileIdentity[] = []
            for (const { dir, files: names } of paths) {
              try {
                await directory(dir)
              } catch (error) {
                if (absent(error)) continue
                throw error
              }
              for (const name of names) {
                const path = join(dir, name)
                const entry = await fileIdentity(path, name, true).catch((error: unknown) => {
                  if (!absent(error)) throw error
                })
                if (!entry) continue
                await rename(path, join(saved, name))
                files.push(entry)
              }
            }
            if (!files.some(({ name }) => name === sessionId + (fake ? '.json' : '.db'))) {
              throw new Error('session_cache_conversation_missing')
            }
            const receipt = { format: 1, homeScope: id, chainId: ownerId, sessionId, epoch: scope.epoch,
              account: scope.account, credential: scope.credential, fence: scope.fence, files }
            await writeFile(join(saved, 'manifest.json'), JSON.stringify(receipt), { mode: 0o600, flag: 'wx' })
            return true
          } catch {
            await rm(saved, { recursive: true, force: true })
            return false
          } finally {
            try { await rm(runDirectory, { recursive: true, force: true }) }
            finally { active.delete(id) }
          }
        },
      }
    },
  }
}

export async function prepareSessionCacheRoot(parent: string, role: 'worker' | 'router') {
  const cache = join(await realpath(parent), 'session-cache')
  await directory(cache, true)
  const root = join(cache, role)
  await directory(root, true)
  return root
}

export async function makeProviderLibraryPrivate(home: string) {
  const cli = agyCliDir(home)
  await mkdir(cli, { recursive: true, mode: 0o700 })
  await directory(cli)
  await chmod(cli, 0o700)
}
