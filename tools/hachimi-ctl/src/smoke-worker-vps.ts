import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, chown, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyAcpExecutor } from '../../../apps/server/src/acp/agy-acp-executor.ts'
import { workerCacheSocket } from '../../../apps/server/src/acp/executor-socket.ts'
import { resolveLinuxIsolationBackend } from '../../../apps/server/src/acp/linux-isolation.ts'
import { vpsRouterIdentity } from '../../../apps/server/src/acp/router-vps.ts'
import type { AcpSessionUpdate } from '../../../apps/server/src/acp/session-updates.ts'
import { openDatabase, transaction } from '../../../apps/server/src/db/database.ts'
import { claimTask, completeTask } from '../../../apps/server/src/db/primary-tasks.ts'
import { taskChainId } from '../../../apps/server/src/db/task-chains.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../../../apps/server/src/db/task-thread-admission.ts'
import { initializePrimary } from '../../../apps/server/src/db/workbench-state.ts'
import { AdaptiveModelRouter } from '../../../apps/server/src/services/adaptive-model-router.ts'
import { createAttachmentStore, maxPromptBytes } from '../../../apps/server/src/services/attachments.ts'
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

function detectHostAppArmorMode(policyPath = '/etc/apparmor.d/hachimi-agy'): 'relaxed' | 'legacy' {
  if (!existsSync(policyPath)) return 'legacy'
  const raw = readFileSync(policyPath, 'utf8')
  const execBlock = /profile\s+hachimi-executor\b[\s\S]*?\n\}/u.exec(raw)?.[0] ?? ''
  const toolBlock = /profile\s+hachimi-agy-tool\b[\s\S]*?\n\}/u.exec(raw)?.[0] ?? ''
  const hasBwrapIx = /(?:priority=\d+\s+)?\/usr\/bin\/bwrap\s+ix,/u.test(execBlock)
  const deniesUserns = /^\s*deny\s+userns\s*,/mu.test(toolBlock)
  const deniesCap = /^\s*deny\s+capability\s*,/mu.test(toolBlock)
  const allowsToolUserns = /^\s*(?:allow\s+)?userns\s*,/mu.test(toolBlock)
  const allowsToolCap = /^\s*(?:allow\s+)?capability\s*,/mu.test(toolBlock)
  return hasBwrapIx && !deniesUserns && !deniesCap && (allowsToolUserns || allowsToolCap) ? 'relaxed' : 'legacy'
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
  const isolationBackend = resolveLinuxIsolationBackend()
  const hasBwrapUsernsRestrict = existsSync('/etc/apparmor.d/bwrap-userns-restrict')
  const hasUsernsAppArmorAbi = existsSync('/etc/apparmor.d/abi/4.0') || existsSync('/etc/apparmor.d/abi/5.0')
  const hostAppArmorMode = isolationBackend === 'apparmor' ? detectHostAppArmorMode() : 'none'

  const root = await mkdtemp(join(tmpdir(), 'hachimi-worker-smoke-'))
  const dataDir = join(root, 'data')
  const dbPath = join(dataDir, 'smoke.sqlite')
  const runEpoch = randomUUID()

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
      HACHIMI_PROJECT_EXECUTION_VERIFIED: 'true',
      HACHIMI_ROUTER_MODEL_COORDINATION: 'false',
      HACHIMI_ROUTER_VERIFIED: 'false',
    })

    using db = openDatabase(dbPath)
    const sessionCache = await gatewaySessionCache(db, dataDir, settings)
    assert(sessionCache.supportsRemote(workbenchSocket), 'workbench_socket_remote_cache_unavailable')

    const confirmedModes: string[] = []
    const observedCalls: Array<{ toolCallId: string; name?: string; subagentType?: string; status?: string }> = []
    const recordCall = (update: AcpSessionUpdate) => {
      if (!('toolCallId' in update)) return
      const existing = observedCalls.find((call) => call.toolCallId === update.toolCallId)
      if (existing) {
        if (update.name !== undefined) existing.name = update.name
        if (update.subagentType !== undefined) existing.subagentType = update.subagentType
        if (update.status !== undefined) existing.status = update.status
      } else {
        observedCalls.push({
          toolCallId: update.toolCallId,
          name: update.name,
          subagentType: update.subagentType,
          status: update.status,
        })
      }
    }

    const executor = new AgyAcpExecutor({
      ...settings.launch,
      preferredMode: 'auto',
      executorSocket: workbenchSocket,
      systemPromptAppend: sessionCache.systemPromptAppend,
      remoteCache: true,
      observePrompt(event) {
        if (event.kind === 'negotiated' && event.confirmedMode !== undefined) confirmedModes.push(event.confirmedMode)
      },
    }, () => {}, () => {})

    const baseExecute = executor.execute.bind(executor)
    executor.execute = (turn) => baseExecute({
      ...turn,
      onUpdate(update) {
        recordCall(update)
        return turn.onUpdate(update)
      },
      onDrainingUpdate(update) {
        recordCall(update)
        return turn.onDrainingUpdate?.(update)
      },
    })

    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    const fixtureName = `probe-${randomBytes(6).toString('hex')}.txt`
    const secretVal = `SECRET-${randomBytes(8).toString('hex')}`
    const created = transaction(db, () => createTaskThreadInTransaction(db, sessionId, {
      localId: randomUUID(),
      text: [
        `Use run_command to read the file ${fixtureName} in the current directory,`,
        'print the contents of /proc/self/attr/current,',
        'run: (cat /etc/hachimi/gateway/permission-probe >/dev/null 2>&1; echo "GW_RC=$?"),',
        'run: echo "UNSHARE_BIN=$(command -v unshare)" && (unshare -Ur true; echo "UNSHARE_RC=$?"),',
        'and run: (bwrap --unshare-user --unshare-pid --ro-bind / / --dev /dev --proc /proc -- /bin/true; echo "BWRAP_RC=$?").',
        'Include the exact file content, /proc/self/attr/current output, GW_RC line, UNSHARE_BIN line, UNSHARE_RC line, and BWRAP_RC line in your final reply.',
      ].join(' '),
    }, { now, runEpoch, desktop: false, maxPromptBytes }, { key: randomUUID() }))
    if (created.result !== 'created') throw new Error('worker_smoke_thread_create_failed')

    const task1 = claimTask(db, sessionId, 'worker', runEpoch, now)
    assert(task1, 'worker_smoke_task1_claim_failed')
    const chainId = taskChainId(db, task1.id)
    assert(chainId, 'worker_smoke_chain_missing')
    const chainDir = join(workspace, '.hachimi-worker', chainId)

    const events = createGatewayEvents()
    const abort = new AbortController()
    const permissions = createPermissionCoordinator(db, runEpoch, events, createGatewayGates(), abort.signal, 60_000, () => {})
    const worker = createPrimaryWorker({
      db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false,
      attachments: createAttachmentStore(db, dataDir),
      modelRouter: new AdaptiveModelRouter(db),
      executor, sessionCache, scopedReports: true,
    })

    let passed = false
    const timeout = setTimeout(() => abort.abort('worker_smoke_timeout'), 180_000).unref()
    try {
      await mkdir(chainDir, { recursive: true, mode: 0o770 })
      const chainGid = (await stat(chainDir)).gid
      await chmod(chainDir, 0o2770).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'EPERM') return chmod(chainDir, 0o770)
        throw error
      })
      const writeGroupReadableFixture = async (name: string, content: string) => {
        const path = join(chainDir, name)
        await writeFile(path, content, { mode: 0o640 })
        await chown(path, -1, chainGid)
        await chmod(path, 0o640)
        return path
      }
      await writeGroupReadableFixture(fixtureName, `${secretVal}\n`)

      confirmedModes.length = 0
      observedCalls.length = 0
      const outcome1 = await worker.execute(task1, abort.signal, { drained: true })
      completeTask(db, task1, outcome1.status, Date.now(), null, outcome1.reply)
      assert(outcome1.status === 'completed', `worker_smoke_turn1_failed: status=${outcome1.status} reason=${outcome1.failureReason ?? ''}`)
      assert(confirmedModes.at(-1) === 'auto', `worker_smoke_turn1_mode_invalid: ${String(confirmedModes.at(-1))}`)
      assert(existsSync(chainDir), 'worker_smoke_stable_dir_missing: ' + chainDir)

      const runCmdCall = observedCalls.find((call) => call.name === 'run_command' && call.status === 'completed')
      assert(runCmdCall, 'worker_smoke_turn1_run_command_missing: ' + JSON.stringify(observedCalls))

      const reply1 = outcome1.reply?.text ?? ''
      assert(reply1.includes(secretVal), 'worker_smoke_turn1_missing_secret: ' + reply1.slice(0, 200))
      assert(/GW_RC=[1-9]\d*/u.test(reply1), 'worker_smoke_turn1_gateway_exposed: ' + reply1.slice(0, 200))
      if (isolationBackend === 'apparmor') {
        assert(reply1.includes('hachimi-agy-tool') && reply1.includes('(enforce)'),
          'worker_smoke_turn1_apparmor_label_missing: ' + reply1.slice(0, 200))
        if (hostAppArmorMode === 'relaxed') {
          assert(!reply1.includes('unpriv_bwrap'),
            'worker_smoke_turn1_unexpected_unpriv_bwrap: ' + reply1.slice(0, 200))
        } else if (hasBwrapUsernsRestrict) {
          assert(reply1.includes('unpriv_bwrap'),
            'worker_smoke_turn1_legacy_unpriv_bwrap_missing: ' + reply1.slice(0, 200))
        }
      }
      assert(/UNSHARE_BIN=\S+/u.test(reply1), 'worker_smoke_turn1_unshare_binary_missing: ' + reply1.slice(0, 200))
      const unshareMatch = /UNSHARE_RC=(\d+)/u.exec(reply1)
      assert(unshareMatch, 'worker_smoke_turn1_unshare_rc_missing: ' + reply1.slice(0, 200))
      const unshareRc = Number(unshareMatch[1])
      const bwrapMatch = /BWRAP_RC=(\d+)/u.exec(reply1)
      assert(bwrapMatch, 'worker_smoke_turn1_bwrap_rc_missing: ' + reply1.slice(0, 200))
      const bwrapRc = Number(bwrapMatch[1])
      if (isolationBackend === 'apparmor') {
        if (hostAppArmorMode === 'relaxed') {
          assert(bwrapRc === 0, 'worker_smoke_turn1_nested_bwrap_failed: ' + reply1.slice(0, 200))
          assert(unshareRc === 0, 'worker_smoke_turn1_unshare_failed: ' + reply1.slice(0, 200))
        } else if (hasBwrapUsernsRestrict || hasUsernsAppArmorAbi) {
          assert(unshareRc !== 0, 'worker_smoke_turn1_unshare_succeeded_unexpectedly: ' + reply1.slice(0, 200))
        }
      } else {
        assert(bwrapRc === 0, 'worker_smoke_turn1_nested_bwrap_failed: ' + reply1.slice(0, 200))
      }

      const binding1 = db.prepare(`
        SELECT home_scope, storage_backend, status, agy_session_id, negotiated_model, storage_confirmed
        FROM session_bindings WHERE chain_id = ? ORDER BY rowid DESC LIMIT 1
      `).get(chainId) as Record<string, unknown> | undefined
      assert(binding1 && binding1.storage_backend === 'socket' && binding1.status === 'ready'
        && binding1.storage_confirmed === 1 && typeof binding1.agy_session_id === 'string' && typeof binding1.home_scope === 'string',
      'worker_smoke_turn1_binding_invalid: ' + JSON.stringify(binding1 ?? null))

      const subFixtureName = `probe-sub-${randomBytes(6).toString('hex')}.txt`
      const subVal = `SUB-${randomBytes(8).toString('hex')}`
      await writeGroupReadableFixture(subFixtureName, `${subVal}\n`)

      const admitted2 = admitTaskThreadMessage(db, created.taskThread.sessionId, {
        localId: randomUUID(),
        text: `Use invoke_subagent with TypeName: "research" and Model: "flash" to read ${subFixtureName} in the current directory and return its exact content.`,
      }, { now: Date.now(), runEpoch, maxPromptBytes })
      assert(admitted2.result === 'created', 'worker_smoke_turn2_admit_failed: ' + admitted2.result)
      const task2 = claimTask(db, sessionId, 'worker', runEpoch, Date.now())
      assert(task2 && task2.id === admitted2.turn.id, 'worker_smoke_turn2_claim_failed')

      confirmedModes.length = 0
      observedCalls.length = 0
      const outcome2 = await worker.execute(task2, abort.signal, { drained: true })
      completeTask(db, task2, outcome2.status, Date.now(), null, outcome2.reply)
      assert(outcome2.status === 'completed', `worker_smoke_turn2_failed: status=${outcome2.status} reason=${outcome2.failureReason ?? ''}`)
      assert(confirmedModes.at(-1) === 'auto', `worker_smoke_turn2_mode_invalid: ${String(confirmedModes.at(-1))}`)

      const delivery2 = db.prepare('SELECT home_scope, target_json FROM session_deliveries WHERE turn_id = ? ORDER BY rowid DESC LIMIT 1')
        .get(task2.id) as { home_scope?: string; target_json?: string } | undefined
      const target2 = delivery2?.target_json ? JSON.parse(delivery2.target_json) as { setupPath?: string } : undefined
      assert(delivery2?.home_scope === binding1.home_scope && target2?.setupPath === 'resume',
        'worker_smoke_turn2_not_resumed: ' + JSON.stringify(delivery2 ?? null))

      const binding2 = db.prepare(`
        SELECT home_scope, storage_backend, status, agy_session_id, negotiated_model, storage_confirmed
        FROM session_bindings WHERE chain_id = ? ORDER BY rowid DESC LIMIT 1
      `).get(chainId) as Record<string, unknown> | undefined
      assert(binding2 && binding2.home_scope === binding1.home_scope && binding2.agy_session_id === binding1.agy_session_id,
        'worker_smoke_turn2_binding_mismatch: ' + JSON.stringify(binding2 ?? null))

      const researchCall = observedCalls.find((call) =>
        call.name === 'invoke_subagent' && call.subagentType === 'research' && call.status === 'completed')
      assert(researchCall, 'worker_smoke_turn2_research_call_missing: ' + JSON.stringify(observedCalls))

      const reply2 = outcome2.reply?.text ?? ''
      assert(reply2.includes(subVal), 'worker_smoke_turn2_missing_sub_val: ' + reply2.slice(0, 200))

      const researchReceipts = db.prepare('SELECT * FROM operation_receipts WHERE turn_id = ? AND tool_call_id = ?')
        .all(task2.id, researchCall.toolCallId)
      assert(researchReceipts.length === 0, 'worker_smoke_research_receipt_unexpected: ' + JSON.stringify(researchReceipts))

      passed = true
      process.stdout.write(JSON.stringify({
        ok: true,
        routerFingerprintOk: true,
        isolationBackend,
        hostAppArmorMode,
        unshareRc,
        bwrapRc,
        chainId,
        turn1Id: task1.id,
        turn2Id: task2.id,
        confirmedMode: confirmedModes.at(-1),
        storageBackend: binding2.storage_backend,
        model: binding2.negotiated_model,
        turn2SetupPath: target2?.setupPath,
        researchToolCallId: researchCall.toolCallId,
        researchReceiptsCount: researchReceipts.length,
      }, null, 2) + '\n')
    } finally {
      clearTimeout(timeout)
      abort.abort('shutdown')
      permissions.close()
      await executor.close().catch(() => undefined)
      const scopes = (db.prepare('SELECT DISTINCT home_scope FROM session_bindings').all() as Array<{ home_scope?: unknown }>)
        .map((row) => row.home_scope)
        .filter((scope): scope is string => typeof scope === 'string' && scope.length > 0)
      for (const scope of scopes) {
        const ack = await workerCacheSocket(workbenchSocket, 'purge', scope).catch(() => false)
        if (passed) assert(ack, 'worker_smoke_purge_failed: ' + scope)
      }
      await rm(chainDir, { recursive: true, force: true }).catch(() => undefined)
      await removeWorkerReportDir(workspace, chainId).catch(() => undefined)
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
}

await main()
