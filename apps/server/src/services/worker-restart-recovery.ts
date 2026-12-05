import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { vaultState } from '../db/broker.ts'
import type { openDatabase } from '../db/database.ts'
import {
  invalidateNonReadyWorkerBindings, invalidateWorkerBinding, invalidateWorkerScopes,
  listReadyWorkerBindings, listStaleRunningWorkers, requeueUntouchedWorker,
  workerRecoveryCandidateInfo,
} from '../db/session-recovery.ts'
import { recoverPrimaryTasks } from '../db/steering.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'

async function hasNonEmptyReportDir(path: string) {
  try {
    return (await readdir(path)).length > 0
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    return true
  }
}

async function purgeStoreEntry(sessionCache: GatewaySessionCache, entry: string) {
  if (z.uuid().safeParse(entry).success) await sessionCache.local.purge(entry)
  else await rm(join(sessionCache.local.root, 'store', entry), { recursive: true, force: true })
}

export async function preserveWorkerCacheOnShutdown(sessionCache: GatewaySessionCache, reason = 'gateway_close') {
  await sessionCache.resetRouter(reason)
}

export async function reconcileWorkerSessionsOnStartup(options: {
  db: ReturnType<typeof openDatabase>
  sessionCache: GatewaySessionCache
  workspace: string
  runEpoch: string
  now?: number
  fake?: boolean
  restoredBackup?: string
  resetReason?: 'agy_auth_changed' | 'backup_restore' | 'key_loss'
}) {
  const { db, sessionCache, workspace, runEpoch, now = Date.now(), fake = false, restoredBackup, resetReason } = options
  db.exec(`UPDATE session_bindings SET auto_compact_epoch=NULL, version=version+1 WHERE auto_compact_epoch IS NOT NULL;
    UPDATE task_threads SET status_label=NULL, version=version+1 WHERE status_label='正在自动压缩上下文…';`)
  const anchor = await sessionCache.local.ensureAnchor()
  const fullResetReason = resetReason
    ?? (restoredBackup !== undefined || vaultState(db).backupRestorePending ? 'backup_restore'
      : anchor.rotated ? 'anchor_corrupted' : undefined)
  if (fullResetReason) {
    await sessionCache.reset(fullResetReason)
    recoverPrimaryTasks(db, now, runEpoch)
    return { fullReset: fullResetReason, requeued: 0, interrupted: 0, keptBindings: 0, invalidatedBindings: 0 }
  }

  await sessionCache.resetRouter('gateway_start')

  let requeued = 0
  let interrupted = 0
  const unsafeScopes = new Set<string>()
  for (const task of listStaleRunningWorkers(db, runEpoch)) {
    const info = workerRecoveryCandidateInfo(db, task, now)
    let diskUnsafe = false
    if (!info.dbUnsafe) {
      for (const scope of info.homeScopes) {
        if (await sessionCache.local.hasRunScope(scope)) { diskUnsafe = true; break }
      }
      if (!diskUnsafe) {
        for (const reportScope of info.reportScopes) {
          if (await hasNonEmptyReportDir(join(workspace, 'reports', reportScope))) { diskUnsafe = true; break }
        }
      }
    }
    if (!info.dbUnsafe && !diskUnsafe && requeueUntouchedWorker(db, task, runEpoch, now)) {
      requeued += 1
    } else {
      interrupted += 1
      for (const scope of info.homeScopes) unsafeScopes.add(scope)
    }
  }

  recoverPrimaryTasks(db, now, runEpoch)
  if (unsafeScopes.size) {
    invalidateWorkerScopes(db, [...unsafeScopes], 'worker_interrupted_unknown')
    await Promise.all([...unsafeScopes].map(async (scope) => {
      await purgeStoreEntry(sessionCache, scope)
      await sessionCache.local.purgeRunScope(scope).catch(() => undefined)
    }))
  }
  invalidateNonReadyWorkerBindings(db, 'gateway_start')

  const identity = await sessionCache.identity('local')
  const surviving = new Set<string>()
  let keptBindings = 0
  let invalidatedBindings = 0
  for (const binding of listReadyWorkerBindings(db)) {
    let invalidReason: string | undefined
    if (binding.storageBackend !== 'local') invalidReason = 'worker_backend_unsupported'
    else if (!identity.reusable || binding.accountId !== identity.account || binding.credentialFingerprint !== identity.credential) {
      invalidReason = 'worker_account_changed'
    } else if (binding.lastModelCallMs === null || binding.lastModelCallMs > now || now - binding.lastModelCallMs > sessionCache.limits.idleMs) {
      invalidReason = 'worker_idle_timeout'
    } else if (binding.estimatedContextTokens === null || binding.estimatedContextTokens > sessionCache.limits.contextTokens) {
      invalidReason = 'worker_context_limit'
    } else if (!binding.agySessionId || !binding.lastRunEpoch) {
      invalidReason = 'worker_epoch_missing'
    } else {
      const validFiles = await sessionCache.local.verifyStoredScope(binding.homeScope, {
        chainId: binding.chainId,
        sessionId: binding.agySessionId,
        epoch: binding.lastRunEpoch,
        account: identity.account,
        credential: identity.credential,
      }, fake)
      if (!validFiles) invalidReason = 'worker_store_corrupted'
    }

    if (invalidReason) {
      invalidateWorkerBinding(db, binding.homeScope, invalidReason)
      await purgeStoreEntry(sessionCache, binding.homeScope)
      invalidatedBindings += 1
    } else {
      surviving.add(binding.homeScope)
      keptBindings += 1
    }
  }

  await Promise.all((await sessionCache.local.listStoreScopes())
    .filter((entry) => !surviving.has(entry))
    .map((entry) => purgeStoreEntry(sessionCache, entry)))
  await Promise.all((await sessionCache.local.listRunScopes())
    .map((entry) => rm(join(sessionCache.local.root, 'run', entry), { recursive: true, force: true })))

  return { fullReset: undefined, requeued, interrupted, keptBindings, invalidatedBindings }
}
