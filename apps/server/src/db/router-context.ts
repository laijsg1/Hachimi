import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { attachmentIdsForMessage } from './attachments.ts'
import { isMessageForgottenOrSuppressed, suppressedArchivedExchangeFilter } from './context-suppression.ts'
import { transaction } from './database.ts'
import { limitBytes } from './context-text.ts'
import { listThreadSupervisorDirectorySummary } from './subsession-supervisor.ts'
import { listTaskThreads } from './task-threads.ts'

export function routerOrigins(db: DatabaseSync, task: TurnV2, seq: number, settled: number, members: readonly string[]) {
  return db.prepare(`
    SELECT m.id, m.seq, m.text, m.reply_to_message_id FROM messages m
    WHERE m.session_id=? AND m.role='user' AND m.seq<=?
      AND m.id NOT IN (SELECT value FROM json_each(?))
      AND EXISTS(SELECT 1 FROM turns t WHERE t.session_id=m.session_id AND t.user_message_id=m.id)
      AND NOT EXISTS(SELECT 1 FROM archived_exchanges e WHERE e.user_message_id=m.id
        AND e.session_id=m.session_id AND e.settled_seq<=? AND e.settled_order<=?)
    ORDER BY m.seq
  `).all(task.sessionId, seq, JSON.stringify(members), seq, settled).map((row) => {
    const messageId = String(row.id)
    const replyTo = typeof row.reply_to_message_id === 'string' && !isMessageForgottenOrSuppressed(db, row.reply_to_message_id)
      ? row.reply_to_message_id
      : null
    return { messageId, seq: Number(row.seq), text: String(row.text), replyTo,
      attachmentIds: attachmentIdsForMessage(db, messageId) }
  })
}

export function routerBypassedMessages(
  db: DatabaseSync, sessionId: string, previousSeq: number, currentSeq: number, members: readonly string[],
) {
  if (currentSeq <= previousSeq) return []
  return db.prepare(`
    SELECT m.id, m.seq, m.role, m.text, m.reply_to_message_id, EXISTS(
      SELECT 1 FROM session_bindings b JOIN session_deliveries d ON d.home_scope=b.home_scope,
        json_each(d.members_json) member
      WHERE b.router_id=m.session_id AND d.state='cancelled' AND json_extract(member.value,'$.messageId')=m.id
    ) AS stopped FROM messages m
    WHERE m.session_id=? AND m.role='user' AND m.seq>? AND m.seq<=?
      AND m.id NOT IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (
        SELECT 1 FROM session_bindings b JOIN session_deliveries d ON d.home_scope=b.home_scope,
          json_each(d.members_json) member
        WHERE b.router_id=m.session_id AND d.state='committed' AND member.value ->> '$.messageId'=m.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM router_batch_members member JOIN turns leader ON leader.id=member.leader_id
        WHERE member.message_id=m.id AND leader.execution_status='completed'
      )
    ORDER BY m.seq LIMIT 21
  `).all(sessionId, previousSeq, currentSeq, JSON.stringify(members)).map((row) => {
    const messageId = String(row.id)
    const replyTo = typeof row.reply_to_message_id === 'string' && !isMessageForgottenOrSuppressed(db, row.reply_to_message_id)
      ? row.reply_to_message_id
      : null
    return {
      messageId, seq: Number(row.seq), role: 'user' as const, ...(row.stopped === 1 && { stopped: true }), text: String(row.text), replyTo,
      attachmentIds: attachmentIdsForMessage(db, messageId),
    }
  })
}

export function updateRouterCompactedBinding(
  db: DatabaseSync, homeScope: string, routerId: string, fence: number, contextTokens: number | null, modelCallMs: number,
) {
  transaction(db, () => {
    const updated = db.prepare(`
      UPDATE session_bindings SET estimated_context_tokens=coalesce(?, estimated_context_tokens), last_model_call_ms=?
      WHERE home_scope=? AND router_id=? AND ((status='busy' AND version=?) OR (status='ready' AND version=?))
      RETURNING status
    `).get(contextTokens, modelCallMs, homeScope, routerId, fence, fence + 1)
    if (!updated) return
    db.prepare(`
      UPDATE router_sessions SET projection_json=json_set(projection_json,
        '$.memory',json('{}'),'$.tasks',json('{}'),'$.ambient',json('{}'),'$.memoryIndexPending',json('true')) WHERE primary_session_id=?
    `).run(routerId)
    // A confirmed prompt may still be waiting for its business settlement.
    // Keep all exposure digests in its target until that settlement succeeds.
    if (updated.status === 'busy') db.prepare(`
      UPDATE session_deliveries SET target_json=json_set(target_json,'$.projection.memoryIndexPending',json('true'))
      WHERE home_scope=? AND fence=? AND state='sending'
    `).run(homeScope, fence)
  })
}

export function routerCurrentOrigin(db: DatabaseSync, task: TurnV2) {
  const row = db.prepare(`
    SELECT id,seq,text,reply_to_message_id FROM messages WHERE id=? AND session_id=? AND role='user' AND seq<=?
  `).get(task.userMessageId, task.sessionId, task.inputWatermarkSeq)
  if (!row) throw new Error('router_origin_missing')
  const replyTo = typeof row.reply_to_message_id === 'string' && !isMessageForgottenOrSuppressed(db, row.reply_to_message_id)
    ? row.reply_to_message_id
    : null
  return { messageId: String(row.id), seq: Number(row.seq), text: String(row.text),
    replyTo, attachmentIds: attachmentIdsForMessage(db, task.userMessageId) }
}

export function routerDirectory(db: DatabaseSync, session: string, seq: number, now: number) {
  const workers = db.prepare(`
    SELECT id, generation, execution_status AS status, title FROM turns
    WHERE session_id=? AND input_watermark_seq<=? AND source='worker'
      AND execution_status IN ('queued','running','cancelling')
    ORDER BY id
  `).all(session, seq).map(({ id, generation, status, title }) => ({
    id: String(id), generation: Number(generation), status: String(status), title: limitBytes(String(title), 320),
  }))
  const visible = new Set(db.prepare(`
    SELECT tt.session_id FROM task_threads tt JOIN messages m ON m.id=tt.anchor_message_id
    WHERE tt.primary_session_id=? AND m.seq<=?
  `).all(session, seq).map(({ session_id }) => String(session_id)))
  const supervisorDigests = listThreadSupervisorDirectorySummary(db, session, now)
  const threads = listTaskThreads(db, session, now).filter(({ sessionId }) => visible.has(sessionId))
    .map(({ sessionId, title, cwd, branchLabel, status, statusLabel, version }) => {
      const digest = supervisorDigests.get(sessionId)
      return {
        id: sessionId, title, cwd, branchLabel, status, statusLabel, version,
        ...(digest?.pendingCheckin && {
          pendingCheckin: {
            category: digest.pendingCheckin.category,
            summary: limitBytes(digest.pendingCheckin.summary, 160),
            viewed: digest.pendingCheckin.viewed,
          },
        }),
        ...(digest?.recentAutoReply && {
          recentAutoReply: {
            count: digest.recentAutoReply.count,
            reason: limitBytes(digest.recentAutoReply.reason, 160),
          },
        }),
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
  return [...workers, ...threads]
}

export function routerHandoffs(db: DatabaseSync, session: string, seq: number, settled: number,
  previous: { seq: number; settled: number }, seed: boolean) {
  const filter = suppressedArchivedExchangeFilter(db, 'e')
  return db.prepare(`
    WITH scope AS (
      SELECT $session AS id,$seq AS seq
      UNION ALL
      SELECT tt.session_id,9223372036854775807 FROM task_threads tt JOIN messages m ON m.id=tt.anchor_message_id
      WHERE tt.primary_session_id=$session AND m.seq<=$seq
    ), visible AS (
      SELECT h.worker_turn_id AS id,t.generation,h.session_id,h.headline,h.status,h.settled_seq,h.settled_order,
        e.settled_order AS archive_order,e.settled_seq AS archive_seq,
        coalesce(anchor.seq,0) AS anchor_seq, tc.id AS chain_id, row_number() OVER(ORDER BY h.settled_order DESC) AS recent
      FROM scope s JOIN worker_handoffs h ON h.session_id=s.id JOIN turns t ON t.id=h.worker_turn_id
      JOIN archived_exchanges e ON e.user_message_id=h.origin_user_message_id AND e.session_id=h.session_id
      LEFT JOIN task_threads tt ON tt.session_id=h.session_id LEFT JOIN messages anchor ON anchor.id=tt.anchor_message_id
      LEFT JOIN task_chain_turns tct ON tct.turn_id=h.worker_turn_id
      LEFT JOIN task_chains tc ON tc.id=tct.chain_id AND tc.thread_session_id IS NULL AND tc.primary_session_id=$session
      WHERE h.settled_seq<=s.seq AND e.settled_seq<=s.seq AND h.settled_order<=$settled AND e.settled_order<=$settled ${filter}
    )
    SELECT * FROM visible WHERE settled_order>$oldSettled OR archive_order>$oldSettled OR anchor_seq>$oldSeq
      OR (session_id=$session AND (settled_seq>$oldSeq OR archive_seq>$oldSeq)) OR ($seed=1 AND recent<=8)
    ORDER BY settled_order
  `).all({ session, seq, settled, oldSeq: previous.seq, oldSettled: previous.settled, seed: Number(seed) })
    .map(({ id, generation, session_id, headline, status, settled_order, settled_seq, chain_id }) => ({
      workerTurnId: String(id), generation: Number(generation), sessionId: String(session_id), status: String(status),
      conclusion: limitBytes(String(headline).split(/[\r\n]/u, 1)[0] ?? '', 320),
      settledOrder: Number(settled_order), seq: Number(settled_seq),
      ...(typeof chain_id === 'string' && { chainId: chain_id }),
    }))
}
