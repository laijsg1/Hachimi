import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskThreadSchema, turnV2Schema, type TurnV2 } from '@hachimi/protocol'
import { workerCacheSocket } from '../../../apps/server/src/acp/executor-socket.ts'
import { vpsRouterIdentity } from '../../../apps/server/src/acp/router-vps.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { taskChainId } from '../../../apps/server/src/db/task-chains.ts'
import { createRestHandler } from '../../../apps/server/src/http/rest.ts'
import { createGateway } from '../../../apps/server/src/services/gateway.ts'
import { gatewayOptions } from '../../../apps/server/src/services/gateway-options.ts'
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
  const vaultKeysPath = join(dataDir, 'vault.keys.json')
  const token = randomBytes(32).toString('base64url')
  const marker = 'VPS-SMOKE-' + randomBytes(6).toString('hex')
  let chainId: string | undefined
  let homeScope: string | undefined
  let targetTurnId: string | undefined

  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await writeFile(vaultKeysPath, JSON.stringify({
      currentKeyId: 'smoke', keys: { smoke: randomBytes(32).toString('base64') },
    }), { mode: 0o600 })

    const settings = gatewayOptions({
      ...process.env,
      HACHIMI_DATABASE: dbPath,
      HACHIMI_DATA_DIR: dataDir,
      HACHIMI_AUTH_TOKEN: token,
      HACHIMI_WORKSPACE: workspace,
      HACHIMI_AGY: agy,
      HACHIMI_PORT: '0',
      HACHIMI_BROKER_PORT: '0',
      HACHIMI_BROKER_FIREWALL_STATE: undefined,
      HACHIMI_OPS_PORT: undefined,
      HACHIMI_LOCAL_MODE: '0',
      HACHIMI_EXECUTOR_SOCKET: workerSocket,
      HACHIMI_WORKBENCH_EXECUTOR_SOCKET: workbenchSocket,
      HACHIMI_PROJECT_EXECUTOR_SOCKET: projectSocket,
      HACHIMI_WORKBENCH_WORKER_VERIFIED: 'true',
      HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED: 'true',
      HACHIMI_WORKBENCH_MULTISLOT_VERIFIED: 'true',
      HACHIMI_PROJECT_EXECUTION_VERIFIED: 'false',
      HACHIMI_MAX_WORKER_SLOTS: '2',
      HACHIMI_ROUTER_MODEL_COORDINATION: 'false',
      HACHIMI_ROUTER_VERIFIED: 'false',
      HACHIMI_DESKTOP_ENABLED: 'false',
      HACHIMI_HEARTBEAT_ENABLED: 'false',
      HACHIMI_REMINDERS_ENABLED: 'false',
      HACHIMI_VAULT_KEYS_PATH: vaultKeysPath,
    })

    const gateway = await createGateway(settings)
    const settled = Promise.withResolvers<TurnV2>()
    const terminalTasks = new Map<string, TurnV2>()
    const replies = new Map<string, string>()
    const subscription = gateway.subscribe((frame) => {
      if (frame.version !== 2) return
      if (frame.type === 'message.created' && frame.message.role === 'assistant' && frame.message.turnId) {
        replies.set(frame.message.turnId, frame.message.text)
      }
      if (frame.type === 'task.updated'
        && ['completed', 'failed', 'cancelled', 'interrupted_unknown', 'needs_review'].includes(frame.task.executionStatus)) {
        terminalTasks.set(frame.task.id, frame.task)
        if (frame.task.id === targetTurnId) settled.resolve(frame.task)
      }
    }, 'active', () => true, 2, true)

    const server = createServer(createRestHandler(gateway))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert(address && typeof address === 'object', 'smoke_http_address_missing')
    const baseUrl = `http://127.0.0.1:${address.port}`

    try {
      const response = await fetch(baseUrl + '/api/task-threads', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
        body: JSON.stringify({
          title: 'VPS Worker Smoke',
          localId: randomUUID(),
          text: `Reply directly with only the exact token ${marker}. Do not use tools.`,
        }),
      })
      assert(response.status === 200 || response.status === 201 || response.status === 202, 'worker_smoke_post_failed: ' + response.status)
      const payload = await response.json() as { taskThread?: unknown; turn?: unknown }
      taskThreadSchema.parse(payload.taskThread)
      const acceptedTurn = turnV2Schema.parse(payload.turn)
      targetTurnId = acceptedTurn.id
      {
        using preDb = openDatabase(dbPath)
        chainId = taskChainId(preDb, targetTurnId) ?? undefined
      }
      const already = terminalTasks.get(targetTurnId)
      if (already) settled.resolve(already)

      const timeout = setTimeout(() => settled.reject(new Error('worker_smoke_timeout')), 90_000).unref()
      const finalTurn = await settled.promise.finally(() => clearTimeout(timeout))
      assert(finalTurn.executionStatus === 'completed', `worker_smoke_failed: status=${finalTurn.executionStatus} reason=${finalTurn.reason ?? ''}`)

      using db = openDatabase(dbPath)
      chainId = taskChainId(db, finalTurn.id) ?? undefined
      assert(chainId, 'worker_smoke_chain_missing')
      const stableDir = join(workspace, '.hachimi-worker', chainId)
      assert(existsSync(stableDir), 'worker_smoke_stable_dir_missing: ' + stableDir)

      const binding = db.prepare('SELECT home_scope, storage_backend, status, agy_session_id, negotiated_model FROM session_bindings WHERE chain_id=? ORDER BY rowid DESC LIMIT 1')
        .get(chainId)
      assert(binding && binding.storage_backend === 'socket' && binding.status === 'ready' && typeof binding.agy_session_id === 'string',
        'worker_smoke_binding_invalid: ' + JSON.stringify(binding ?? null))
      homeScope = String(binding.home_scope)

      const replyText = replies.get(finalTurn.id) ?? ''
      assert(replyText.includes(marker), 'worker_smoke_reply_missing_marker')

      process.stdout.write(JSON.stringify({
        ok: true,
        routerFingerprintOk: true,
        turnId: finalTurn.id,
        chainId,
        storageBackend: binding.storage_backend,
        model: binding.negotiated_model,
        recalledMarker: true,
      }, null, 2) + '\n')
    } finally {
      subscription.close()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      await gateway.close()
    }
  } finally {
    if (homeScope) await workerCacheSocket(workbenchSocket, 'purge', homeScope).catch(() => undefined)
    if (chainId) await removeWorkerReportDir(workspace, chainId).catch(() => undefined)
    if (targetTurnId && targetTurnId !== chainId) await removeWorkerReportDir(workspace, targetTurnId).catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
}

await main()
