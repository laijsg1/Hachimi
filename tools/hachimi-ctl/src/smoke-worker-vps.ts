import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyAcpExecutor } from '../../../apps/server/src/acp/agy-acp-executor.ts'
import { workerCacheSocket } from '../../../apps/server/src/acp/executor-socket.ts'
import { vpsRouterIdentity } from '../../../apps/server/src/acp/router-vps.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { admitPrimaryMessage } from '../../../apps/server/src/db/primary-admission.ts'
import { claimTask } from '../../../apps/server/src/db/primary-tasks.ts'
import { ensureTaskChain, taskChainId } from '../../../apps/server/src/db/task-chains.ts'
import { initializePrimary } from '../../../apps/server/src/db/workbench-state.ts'
import { AdaptiveModelRouter } from '../../../apps/server/src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../../../apps/server/src/services/attachments.ts'
import { createGatewayEvents } from '../../../apps/server/src/services/gateway-events.ts'
import { createGatewayGates } from '../../../apps/server/src/services/gateway-gates.ts'
import { gatewayOptions } from '../../../apps/server/src/services/gateway-options.ts'
import { gatewaySessionCache } from '../../../apps/server/src/services/gateway-session-cache.ts'
import { createPermissionCoordinator } from '../../../apps/server/src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../../../apps/server/src/services/primary-worker.ts'
import { removeWorkerReportDir } from '../../../apps/server/src/services/worker-attempt-environment.ts'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function main() {
  assert(process.platform === 'linux', 'vps_worker_smoke_requires_linux')
  const agy = process.env.HACHIMI_AGY ?? '/usr/local/bin/agy'
  const workspace = process.env.HACHIMI_WORKSPACE ?? '/var/lib/hachimi/workspace'
  const workbenchSocket = process.env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET ?? '/run/hachimi-acp/workbench.sock'
  const workerSocket = process.env.HACHIMI_EXECUTOR_SOCKET ?? '/run/hachimi-acp/worker.sock'
  const projectSocket = process.env.HACHIMI_PROJECT_EXECUTOR_SOCKET ?? '/run/hachimi-acp/project.sock'
  const identity = vpsRouterIdentity(agy)
  assert(Boolean(identity.fingerprint), 'router_identity_missing')

  const root = await mkdtemp(join(tmpdir(), 'hachimi-worker-smoke-'))
  const dataDir = join(root, 'data')
  const dbPath = join(dataDir, 'smoke.sqlite')
  const marker = 'VPS-SMOKE-' + randomBytes(6).toString('hex')
  const runEpoch = randomUUID()
  let chainId: string | undefined
  let homeScope: string | undefined

  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const settings = gatewayOptions({
      ...process.env,
      HACHIMI_DATABASE: dbPath,
      HACHIMI_DATA_DIR: dataDir,
      HACHIMI_AUTH_TOKEN: randomBytes(32).toString('base64url'),
      HACHIMI_WORKSPACE: workspace,
      HACHIMI_AGY: agy,
      HACHIMI_PORT: '0',
      HACHIMI_LOCAL_MODE: '0',
      HACHIMI_EXECUTOR_SOCKET: workerSocket,
      HACHIMI_WORKBENCH_EXECUTOR_SOCKET: workbenchSocket,
      HACHIMI_PROJECT_EXECUTOR_SOCKET: projectSocket,
      HACHIMI_WORKBENCH_WORKER_VERIFIED: 'true',
      HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED: 'true',
      HACHIMI_WORKBENCH_MULTISLOT_VERIFIED: 'true',
      HACHIMI_PROJECT_EXECUTION_VERIFIED: 'true',
      HACHIMI_ROUTER_MODEL_COORDINATION: 'false',
      HACHIMI_ROUTER_VERIFIED: 'false',
    })

    using db = openDatabase(dbPath)
    const sessionCache = await gatewaySessionCache(db, dataDir, settings)
    assert(sessionCache.supportsRemote(workbenchSocket), 'workbench_socket_remote_cache_unavailable')
    const executor = new AgyAcpExecutor({
      ...settings.launch,
      executorSocket: workbenchSocket,
      systemPromptAppend: sessionCache.systemPromptAppend,
      remoteCache: true,
    }, () => {}, () => {})

    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    admitPrimaryMessage(db, sessionId, {
      localId: randomUUID(),
      text: `Reply directly with only the exact token ${marker}. Do not use tools.`,
    }, { now, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 12 * 1024 ** 2 })
    const task = claimTask(db, sessionId, 'worker', runEpoch, now)
    assert(task, 'worker_smoke_task_claim_failed')
    chainId = ensureTaskChain(db, task)
    assert(chainId && taskChainId(db, task.id) === chainId, 'worker_smoke_chain_missing')

    const events = createGatewayEvents()
    const abort = new AbortController()
    const permissions = createPermissionCoordinator(db, runEpoch, events, createGatewayGates(), abort.signal, 60_000, () => {})
    const worker = createPrimaryWorker({
      db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false,
      attachments: createAttachmentStore(db, dataDir),
      modelRouter: new AdaptiveModelRouter(db),
      executor, sessionCache, scopedReports: true,
    })

    const timeout = setTimeout(() => abort.abort('worker_smoke_timeout'), 90_000).unref()
    try {
      const outcome = await worker.execute(task, abort.signal, { drained: true }).finally(() => clearTimeout(timeout))
      assert(outcome.status === 'completed', `worker_smoke_failed: status=${outcome.status} reason=${outcome.failureReason ?? ''}`)

      const stableDir = join(workspace, '.hachimi-worker', chainId)
      assert(existsSync(stableDir), 'worker_smoke_stable_dir_missing: ' + stableDir)

      const binding = db.prepare('SELECT home_scope, storage_backend, status, agy_session_id, negotiated_model, storage_confirmed FROM session_bindings WHERE chain_id=? ORDER BY rowid DESC LIMIT 1')
        .get(chainId)
      if (binding && typeof binding.home_scope === 'string') homeScope = binding.home_scope
      assert(binding && binding.storage_backend === 'socket'
        && (binding.status === 'ready' || binding.status === 'busy')
        && typeof binding.agy_session_id === 'string',
      'worker_smoke_binding_invalid: ' + JSON.stringify(binding ?? null))

      const replyText = outcome.reply?.text ?? ''
      assert(replyText.includes(marker), 'worker_smoke_reply_missing_marker: ' + replyText.slice(0, 120))

      process.stdout.write(JSON.stringify({
        ok: true,
        routerFingerprintOk: true,
        turnId: task.id,
        chainId,
        storageBackend: binding.storage_backend,
        model: binding.negotiated_model,
        recalledMarker: true,
      }, null, 2) + '\n')
    } finally {
      abort.abort('shutdown')
      await executor.close().catch(() => undefined)
    }
  } finally {
    if (homeScope) await workerCacheSocket(workbenchSocket, 'purge', homeScope).catch(() => undefined)
    if (chainId) await removeWorkerReportDir(workspace, chainId).catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
}

await main()
