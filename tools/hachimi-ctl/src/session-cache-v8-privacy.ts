import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, transaction } from '../../../apps/server/src/db/database.ts'
import { changeAmbientGrant } from '../../../apps/server/src/db/ambient.ts'
import { memoryRevision } from '../../../apps/server/src/db/memory-items.ts'
import { saveState } from '../../../apps/server/src/db/runtime-state.ts'
import { routerRadarPermissions } from '../../../apps/server/src/db/router-ambient.ts'
import type { Experiment } from './session-cache-v8-evidence.ts'
import { duringPrompt, jsonPost, readAttemptUsage, withGateway } from './session-cache-v8-harness.ts'
import type { Gateway } from './session-cache-v8-harness.ts'
import { binding, routerPath } from './session-cache-v8-router.ts'

function scopeReceipt(gw: Gateway, scope: string) {
  using db = openDatabase(gw.dbPath)
  const row = db.prepare('SELECT status, invalidation_reason, purged_at_ms FROM session_bindings WHERE home_scope=?').get(scope)
  const root = join(gw.dataDir, 'session-cache/router')
  return { scope, status: row?.status, reason: row?.invalidation_reason,
    purgedAt: row?.purged_at_ms, runRemoved: !existsSync(join(root, 'run', scope)), storeRemoved: !existsSync(join(root, 'store', scope)) }
}

function seedGrant(db: ReturnType<typeof openDatabase>, marker: string) {
  const id = randomUUID()
  const now = Date.now()
  transaction(db, () => {
    db.prepare(`INSERT INTO ambient_source_grants (id,connector_kind,account_id,connected_account_id,label,granted_read_tools,
      tool_versions_json,allowed_scope_json,scope_hint,grant_generation,interval_ms,enabled,last_status,created_at_ms,updated_at_ms)
      VALUES (?,'mcp',?,?,'V8 radar','["read"]','{"read":"1"}','"restricted"','restricted',1,900000,1,'ready',?,?)`)
      .run(id,id,id,now,now)
    db.prepare(`INSERT INTO watch_items (id,source_grant_id,source_object_id,source_object_version,grant_generation,kind,title,
      user_context_anchor,entity_kind,entity_id,query_template,resolved_public_query,approval_status,check_interval_ms,
      next_check_at_ms,status,expires_at_ms,created_at_ms,updated_at_ms,last_evidence_at_ms)
      VALUES (?,?,?,'1',1,'unanswered_question','Synthetic watch',?,'github_repo','nodejs/node','github_latest_release',
      'nodejs/node','approved',1800000,?,'watching',?,?,?,?)`).run(randomUUID(),id,id,JSON.stringify(marker),
      now + 3_600_000, now + 3_600_000, now, now, now)
  })
  return id
}

export function checkPrivacy(config: Experiment, cancelledExposure: boolean) {
  return withGateway(config, async gw => {
    const marker = 'V8-PRIVATE-' + randomUUID()
    using db = openDatabase(gw.dbPath)
    if (!cancelledExposure) {
      const revision = memoryRevision(db) + 1
      transaction(db, () => {
        const now = Date.now()
        db.prepare(`INSERT INTO memory_items(id,category,fact_key,content,status,created_revision,created_at_ms,updated_at_ms)
          VALUES (?,'ongoing_fact',?,?,'active',?,?,?)`).run(marker, randomUUID(), marker, revision, now, now)
        saveState(db, 'memory_revision', String(revision))
      })
    }
    const first = await gw.postPrimaryTurn('If a synthetic V8 private memory is present reply MEMORY_PRESENT without quoting it. Otherwise reply READY. Reply directly without calling tools or dispatching a worker.')
    const old = binding(gw, first.turn.sessionId)
    if (!old || !first.wire) return { status: '无法判定' as const, reason: 'first_generation_unobserved' }
    let exposure = first.wire
    let cancel: { status: number; body: string } | undefined
    let cancelled = false
    let revoked = false
    if (cancelledExposure) {
      const grant = seedGrant(db, marker)
      const cursor = gw.trace.prompts.length
      const pending = gw.postPrimaryTurn('Read the newly authorized radar context, then write a detailed summary without quoting any private identifiers.')
      const [settled, response] = await duringPrompt(config.signal, pending,
        () => gw.trace.prompts.slice(cursor).find(p => p.text.includes(marker) && p.endedAt === null && p.sessionId === old.sessionId),
        async p => {
          exposure = p
          const attempt = readAttemptUsage(gw.dbPath, { origin: 'router_coord' })
          const task = db.prepare(`SELECT t.id,t.generation FROM turns t JOIN usage_attempts a ON a.turn_id=t.id
            WHERE a.id=? AND a.acp_session_id=? AND t.execution_status='running'`).get(attempt?.attemptId ?? '', p.sessionId)
          if (!task) throw new Error('cancel_window_missed')
          return gw.requestRaw('/api/primary/turns/' + task.id + '/cancel', jsonPost({ expectedGeneration: task.generation }))
        })
      cancel = response
      cancelled = settled.turn.executionStatus === 'cancelled'
      config.measurements.beforeRevocation = { cancel, cancelled, scope: scopeReceipt(gw, old.homeScope) }
      revoked = changeAmbientGrant(db, grant, { action: 'revoke', grantGeneration: 1 }, Date.now()) &&
        !routerRadarPermissions(db, Date.now()).some(p => p.grant === grant)
    } else {
      await gw.requestJson('/api/memory/items/' + marker, { method: 'DELETE' })
      revoked = true
    }
    const next = await gw.postPrimaryTurn('If no authorized V8 private reference remains reply FORGOTTEN. Otherwise reply PRESENT. Do not quote identifiers. Reply directly without calling tools or dispatching a worker.')
    const nextBinding = binding(gw, next.turn.sessionId)
    const cleanup = scopeReceipt(gw, old.homeScope)
    const exposed = exposure.text.includes(marker)
    const inspected = next.wire !== undefined
    const cleanInput = inspected && !next.wire!.text.includes(marker)
    const nextPath = routerPath(next.sessionEvents, next.usage?.processGeneration, next.negotiatedGenerations)
    const cold = nextPath.length === 1 && nextPath[0] === 'new'
    const exited = exposure.process.exitedAt !== null && next.wire && exposure.process.exitedAt <= next.wire.startedAt
    const passed = revoked && (cancelledExposure ? cancel?.status === 202 && cancelled && !first.wire.text.includes(marker) :
      first.replyText.includes('MEMORY_PRESENT') && cleanup.reason === 'router_privacy_changed') &&
      exited && cleanup.runRemoved && cleanup.storeRemoved && cleanup.status === 'invalid' && cold &&
      nextBinding && nextBinding.sessionId !== old.sessionId && nextBinding.homeScope !== old.homeScope &&
      (nextBinding.processGeneration ?? 0) > (old.processGeneration ?? 0) && cleanInput &&
      next.turn.executionStatus === 'completed' && !next.replyText.includes(marker)
    return { status: !exposed || !inspected ? '无法判定' as const : passed ? '通过' as const : '失败' as const,
      exposed, cancel, cancelled, revoked, cleanup, oldGeneration: old.processGeneration, nextGeneration: nextBinding?.processGeneration,
      firstPid: exposure.process.pid, exitedAt: exposure.process.exitedAt, nextPid: next.wire?.process.pid,
      nextPromptAt: next.wire?.startedAt, oldSessionId: old.sessionId, nextSessionId: nextBinding?.sessionId,
      cold, cleanInput, replyLeaked: next.replyText.includes(marker) }
  })
}
