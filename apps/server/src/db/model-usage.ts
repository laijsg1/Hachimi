import type { DatabaseSync } from 'node:sqlite'
import type { UsageAttempt, UsageCall, UsageCapture } from '../model-usage-types.ts'
import { tokenCount, usageIdentifier } from '../model-usage-values.ts'
import { transaction } from './database.ts'

export function interruptPendingModelUsage(db: DatabaseSync) {
  db.exec("UPDATE usage_attempts SET outcome='interrupted_unknown', capture='unavailable' WHERE outcome='pending'")
}

export function beginModelUsage(db: DatabaseSync, attempt: UsageAttempt) {
  const { context } = attempt
  db.prepare(`
    INSERT INTO usage_attempts (
      id, role, origin, turn_id, product_session_id, turn_generation, worker_attempt_no,
      process_id, process_generation, acp_session_id, provider_version, negotiated_model,
      started_at_ms, outcome, capture, input_basis
    ) VALUES (?, ?, ?, (SELECT id FROM turns WHERE id=?), (SELECT id FROM sessions WHERE id=?),
      ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', 'unknown')
    ON CONFLICT(id) DO NOTHING
  `).run(attempt.id, context.role, context.origin, context.turnId ?? null, context.productSessionId ?? null,
    context.turnGeneration ?? null, context.workerAttemptNo ?? null, attempt.processId,
    attempt.processGeneration, attempt.acpSessionId, usageIdentifier(attempt.providerVersion), usageIdentifier(attempt.negotiatedModel), attempt.startedAtMs)
}

type StoredCall = UsageCall & { id: number; attemptId: string }
const callColumns = `id, attempt_id AS attemptId, gen_rowid AS rowid, acp_call_key AS callKey,
  evidence, model, input_total AS inputTotal, input_miss AS inputMiss, cache_read AS cacheRead,
  output_tokens AS output, pair_status AS pairStatus`

function mergeSingle(physical: UsageCall, acp: UsageCall): UsageCall {
  const fields = ['inputMiss', 'cacheRead', 'output', 'inputTotal'] as const
  const mismatch = fields.some((field) => physical[field] !== null && acp[field] !== null && physical[field] !== acp[field])
  const conflict = mismatch || physical.pairStatus === 'conflict' || acp.pairStatus === 'conflict'
  const readable = physical.model !== null || fields.some((field) => physical[field] !== null)
  const merged: UsageCall = { ...physical, evidence: 'both', callKey: acp.callKey }
  if (!conflict && readable) {
    for (const field of fields) merged[field] ??= acp[field]
    if (merged.inputMiss !== null && merged.cacheRead !== null) merged.inputTotal = tokenCount(merged.inputMiss + merged.cacheRead)
  }
  merged.pairStatus = conflict ? 'conflict'
    : merged.inputTotal !== null && merged.cacheRead !== null ? 'known' : 'unknown'
  return merged
}

function writeCall(db: DatabaseSync, attempt: UsageAttempt, call: UsageCall, existing?: number) {
  const values = [call.rowid, usageIdentifier(call.callKey), call.evidence, usageIdentifier(call.model), call.inputTotal,
    call.inputMiss, call.cacheRead, call.output, call.pairStatus] as const
  const scope = attempt.homeScope === undefined ? [] : [attempt.homeScope]
  if (existing !== undefined) {
    db.prepare(`
      UPDATE usage_calls SET gen_rowid=?, acp_call_key=?, evidence=?, model=?, input_total=?,
        input_miss=?, cache_read=?, output_tokens=?, pair_status=? ${scope.length ? ' , home_scope=?' : ''} WHERE id=?
    `).run(...values, ...scope, existing)
  } else {
    db.prepare(`
      INSERT INTO usage_calls (attempt_id,process_id,acp_session_id,gen_rowid,acp_call_key,evidence,
        model,input_total,input_miss,cache_read,output_tokens,pair_status${scope.length ? ',home_scope' : ''})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${scope.length ? ', ?' : ''})
    `).run(attempt.id, attempt.processId, attempt.acpSessionId, ...values, ...scope)
  }
}

function readSingle(db: DatabaseSync, attemptId: string) {
  const rows = db.prepare(`SELECT ${callColumns} FROM usage_calls WHERE attempt_id=? LIMIT 2`).all(attemptId) as StoredCall[]
  return rows.length === 1 ? rows[0] : undefined
}

function physicalCapture(capture: unknown) {
  return capture === 'read' || capture === 'partial'
}

export function finishModelUsage(db: DatabaseSync, attempt: UsageAttempt, result: UsageCapture) {
  return transaction(db, () => {
    const identity = [attempt.id, attempt.processId, attempt.acpSessionId] as const
    const prior = db.prepare(`
      SELECT capture, expected_calls FROM usage_attempts WHERE id=? AND process_id=? AND acp_session_id=?
    `).get(...identity)
    if (!prior) return
    const physical = physicalCapture(result.capture)
    const hadPhysical = physicalCapture(prior.capture)
    const supplement = result.calls.length === 1 && result.expectedCalls === 1 ? result.calls[0] : undefined
    if (!physical && hadPhysical) {
      const existing = prior.expected_calls === 1 ? readSingle(db, attempt.id) : undefined
      if (existing && existing.rowid !== null && supplement?.callKey === 'single') {
        writeCall(db, attempt, mergeSingle(existing, supplement), existing.id)
        db.prepare(`
          UPDATE usage_attempts SET input_basis=CASE WHEN input_basis='unknown' THEN ? ELSE input_basis END,
            acp_input=coalesce(acp_input,?), acp_read=coalesce(acp_read,?), acp_output=coalesce(acp_output,?) WHERE id=?
        `).run(result.basis, result.acp.input, result.acp.read, result.acp.output, attempt.id)
      }
      return
    }
    const rowByKey = db.prepare(`SELECT ${callColumns} FROM usage_calls WHERE attempt_id=? AND acp_call_key=?`)
    const bound = physical && supplement && supplement.rowid !== null
      ? rowByKey.get(attempt.id, supplement.callKey ?? 'single') as StoredCall | undefined : undefined
    if (physical) {
      const matched = result.calls.flatMap(({ callKey }) => callKey === null ? [] : [callKey])
      if (bound?.callKey) matched.push(bound.callKey)
      db.prepare(`
        DELETE FROM usage_calls WHERE attempt_id=? AND gen_rowid IS NULL
          AND acp_call_key NOT IN (SELECT value FROM json_each(?))
      `).run(attempt.id, JSON.stringify(matched))
    }
    let collision = false
    const scopedRow = attempt.homeScope && db.prepare(`
      SELECT ${callColumns} FROM usage_calls WHERE home_scope=? AND acp_session_id=? AND gen_rowid=?
    `)
    for (const call of result.calls) {
      const owned = call.rowid === null ? undefined : ((scopedRow
        ? scopedRow.get(attempt.homeScope!, attempt.acpSessionId, call.rowid) : undefined) ?? db.prepare(`
        SELECT ${callColumns} FROM usage_calls WHERE process_id=? AND acp_session_id=? AND gen_rowid=?
      `).get(attempt.processId, attempt.acpSessionId, call.rowid)) as StoredCall | undefined
      if (owned && owned.attemptId !== attempt.id) {
        collision = true
        if (bound?.rowid === null) db.prepare('DELETE FROM usage_calls WHERE id=?').run(bound.id)
        continue
      }
      const keyed = call.callKey !== null ? rowByKey.get(attempt.id, call.callKey) as StoredCall | undefined : undefined
      const existing = owned ?? keyed ?? bound
      const supplemental = call.rowid !== null && existing && (existing.rowid === null || existing.callKey === 'single')
      writeCall(db, attempt, supplemental ? mergeSingle(call, existing) : call, existing?.id)
    }
    const { acp } = result
    db.prepare(`
      UPDATE usage_attempts SET outcome=?, capture=?, expected_calls=?,
        input_basis=CASE WHEN ?='unknown' THEN input_basis ELSE ? END,
        acp_input=coalesce(?,acp_input), acp_read=coalesce(?,acp_read), acp_output=coalesce(?,acp_output)
      WHERE id=? AND process_id=? AND acp_session_id=?
    `).run(result.outcome, collision ? 'ambiguous' : result.capture, collision ? null : result.expectedCalls,
      result.basis, result.basis, acp.input, acp.read, acp.output, ...identity)
    return collision
  })
}
