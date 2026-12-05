import { createHmac } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { agyCliDir, privateToken, routerTokenName } from './router-credentials.ts'
import type { RouterCacheScope } from './router-cache-scope.ts'
import type { WorkerActivation } from './worker-cache-scope.ts'
import {
  anchorFileName, directory, fileIdentity, isAbsent, loadCacheAnchor, rotateCacheAnchor,
  storagePaths, verifyStoredManifest,
} from './session-cache-anchor.ts'
import type { FileIdentity } from './session-cache-anchor.ts'

export function createSessionCache(root: string, flatRuntime?: string) {
  let anchor: Promise<{ account: string; key: Buffer; rotated: boolean }> | undefined
  const active = new Set<string>()
  const store = flatRuntime ? root : join(root, 'store')
  const run = join(root, 'run')

  async function ensureAnchor() {
    anchor ??= loadCacheAnchor(root)
    return anchor
  }

  async function snapshotDirectory(saved: string, epoch: string) {
    if (flatRuntime) return saved
    const checkpoint = join(root, 'checkpoints', basename(saved), z.uuid().parse(epoch))
    return await lstat(checkpoint).then(() => true, (error: unknown) => {
      if (isAbsent(error)) return false
      throw error
    }) ? checkpoint : saved
  }

  // The binding epoch selects the committed HOME if the gateway stopped between disk and SQLite commits.
  async function reconcileSnapshot(id: string, epoch: string) {
    if (flatRuntime) return
    const saved = join(store, id)
    const selected = await snapshotDirectory(saved, epoch)
    if (selected !== saved) {
      await rm(saved, { recursive: true, force: true })
      await rename(selected, saved)
    }
    await rm(join(root, 'checkpoints', id), { recursive: true, force: true })
  }

  async function init() {
    const loaded = await ensureAnchor()
    if (!flatRuntime) await Promise.all([directory(store, true), directory(run, true)])
    return loaded
  }

  return {
    root,
    ensureAnchor: init,
    async reconcileSnapshot(homeScope: string, epoch: string) {
      const id = z.uuid().parse(homeScope)
      if (active.has(id)) throw new Error('session_cache_active')
      await reconcileSnapshot(id, epoch)
    },
    async temporary() {
      await init()
      return mkdtemp(join(run, 'router-ephemeral-'))
    },
    async listStoreScopes() {
      await init()
      return (await readdir(store)).filter((entry) => entry !== anchorFileName)
    },
    async listRunScopes() {
      await init()
      return flatRuntime
        ? (await readdir(flatRuntime)).filter((entry) => entry.startsWith('router-home-'))
        : await readdir(run)
    },
    async hasRunScope(homeScope: string) {
      const id = z.uuid().parse(homeScope)
      return lstat(join(run, id)).then(() => true, (error: unknown) => {
        if (isAbsent(error)) return false
        throw error
      })
    },
    async purgeRunScope(homeScope: string) {
      await init()
      const id = z.uuid().parse(homeScope)
      if (active.has(id)) throw new Error('session_cache_active')
      await rm(join(run, id), { recursive: true, force: true })
    },
    async verifyStoredScope(homeScope: string, expected: {
      chainId: string; sessionId: string; epoch: string; account: string; credential: string
    }, fake: boolean) {
      try {
        await init()
        const id = z.uuid().parse(homeScope)
        await verifyStoredManifest(await snapshotDirectory(join(store, id), expected.epoch), { ...expected, homeScope: id }, fake)
        if (!active.has(id)) await reconcileSnapshot(id, expected.epoch)
        return true
      } catch {
        return false
      }
    },
    async credential(sourceHome: string | undefined, fake: boolean, authGeneration?: string) {
      const { account, key } = await ensureAnchor()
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
          if (!isAbsent(error)) throw error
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
        if (!flatRuntime) await rm(join(root, 'checkpoints', scope), { recursive: true, force: true })
        return
      }
      if (active.size) throw new Error('session_cache_active')
      if (flatRuntime) await Promise.all((await readdir(flatRuntime)).filter((entry) => entry.startsWith('router-home-'))
        .map((entry) => rm(join(flatRuntime, entry), { recursive: true, force: true })))
      await Promise.all((flatRuntime ? [store] : [store, run]).map(async (parent) => {
        await Promise.all((await readdir(parent)).filter((entry) => entry !== anchorFileName)
          .map((entry) => rm(join(parent, entry), { recursive: true, force: true })))
      }))
      if (!flatRuntime) await rm(join(root, 'checkpoints'), { recursive: true, force: true })
      const fresh = await rotateCacheAnchor(root)
      anchor = Promise.resolve({ ...fresh, rotated: false })
    },
    async activate(scope: WorkerActivation | RouterCacheScope, fake: boolean) {
      const id = z.uuid().parse(scope.homeScope)
      const ownerId = scope.role === 'router' ? scope.routerId : scope.chainId
      if (active.has(id)) throw new Error('session_cache_active')
      active.add(id)
      const runDirectory = flatRuntime ? join(flatRuntime, 'router-home-' + id) : join(run, id)
      const home = flatRuntime ? runDirectory : join(runDirectory, 'home')
      const saved = join(store, id)
      const resumedRouter = scope.role === 'router' && Boolean(scope.sessionId)
      const keepPrevious = resumedRouter || (scope.role === 'worker' && scope.preserveSnapshot === true && Boolean(scope.sessionId))
      const maintenance = scope.role === 'worker' && scope.maintenance === true
      let activated = false
      try {
        await init()
        await mkdir(runDirectory, { mode: 0o700 })
        activated = true
        if (!flatRuntime) await mkdir(home, { mode: 0o700 })
        if (scope.sessionId) {
          const expectedEpoch = scope.role === 'worker' ? (scope.expectedEpoch ?? scope.epoch) : scope.epoch
          const sourceDir = await snapshotDirectory(saved, expectedEpoch)
          const receipt = await verifyStoredManifest(sourceDir, {
            homeScope: id, chainId: ownerId, sessionId: scope.sessionId, epoch: expectedEpoch,
            account: scope.account, credential: scope.credential, fence: scope.fence,
          }, fake)
          if (scope.role === 'worker') await reconcileSnapshot(id, expectedEpoch)
          const expected = storagePaths(home, scope.sessionId, fake)
          for (const entry of receipt.files) {
            const source = join(saved, entry.name)
            const target = expected.find(({ files }) => files.includes(entry.name))!.dir
            await mkdir(target, { recursive: true, mode: 0o700 })
            const destination = join(target, entry.name)
            // Keep the verified checkpoint (including its inode identities and prior fence)
            // independent of mutations made by a cold router during negotiation.
            if (keepPrevious) await copyFile(source, destination, constants.COPYFILE_FICLONE)
            else await rename(source, destination)
          }
          if (!keepPrevious) await rm(saved, { recursive: true })
        } else if (await lstat(saved).then(() => true, (error: unknown) => {
          if (isAbsent(error)) return false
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
        async finish(sessionId?: string, preservePrevious = false) {
          // Keep the prior epoch until SQLite accepts the staged HOME. Either epoch can recover after a crash.
          const checkpoints = join(root, 'checkpoints', id)
          const staging = join(runDirectory, 'checkpoint')
          try {
            if (!sessionId) {
              if (keepPrevious && preservePrevious) return true
              if (keepPrevious && !maintenance) await rm(saved, { recursive: true, force: true })
              return false
            }
            const paths = storagePaths(home, sessionId, fake)
            await mkdir(staging, { mode: 0o700 })
            const files: FileIdentity[] = []
            for (const { dir, files: names } of paths) {
              try {
                await directory(dir, false, true)
              } catch (error) {
                if (isAbsent(error)) continue
                throw error
              }
              for (const name of names) {
                const path = join(dir, name)
                const entry = await fileIdentity(path, name, true).catch((error: unknown) => {
                  if (!isAbsent(error)) throw error
                })
                if (!entry) continue
                await rename(path, join(staging, name))
                files.push(entry)
              }
            }
            if (!files.some(({ name }) => name === sessionId + (fake ? '.json' : '.db'))) {
              throw new Error('session_cache_conversation_missing')
            }
            const receipt = { format: 1, homeScope: id, chainId: ownerId, sessionId, epoch: scope.epoch,
              account: scope.account, credential: scope.credential, fence: scope.fence, files }
            await writeFile(join(staging, 'manifest.json'), JSON.stringify(receipt), { mode: 0o600, flag: 'wx' })
            if (keepPrevious && !maintenance) await rm(saved, { recursive: true, force: true })
            if (maintenance && scope.role === 'worker') {
              const previousEpoch = z.uuid().parse(scope.expectedEpoch)
              await mkdir(checkpoints, { recursive: true, mode: 0o700 })
              await rename(saved, join(checkpoints, previousEpoch))
            }
            await rename(staging, saved)
            if (!maintenance && !flatRuntime) await rm(checkpoints, { recursive: true, force: true })
            return true
          } catch {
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
  await directory(cli, false, true)
}
