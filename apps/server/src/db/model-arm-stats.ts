import type { DatabaseSync } from 'node:sqlite'
import type { SessionConfig, TaskBucket, TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'

export type ModelArm = { modelId: string; thoughtLevel: string }
export type BucketArm = ModelArm & { taskBucket: TaskBucket }
export type ModelExecution = BucketArm & { routingMode: SessionConfig['routingMode']; attemptNo: number }
type Signal = 'completed' | 'failed' | 'corrected' | 'downloaded' | 'rate_limited'

const prior = { alpha: 2, beta: 1, latency_ema_ms: 15_000, sample_count: 0, cooldown_until_ms: 0, consecutive_429: 0 }
const gamma = 0.98
const armKey = (arm: BucketArm) => [arm.taskBucket, arm.modelId, arm.thoughtLevel] as const

export function modelArmStats(db: DatabaseSync, arm: BucketArm) {
  const row = db.prepare('SELECT * FROM model_arm_stats WHERE task_bucket = ? AND model_id = ? AND thought_level = ?').get(...armKey(arm))
  if (!row) return prior
  return {
    alpha: Number(row.alpha), beta: Number(row.beta), latency_ema_ms: Number(row.latency_ema_ms),
    sample_count: Number(row.sample_count), cooldown_until_ms: Number(row.cooldown_until_ms), consecutive_429: Number(row.consecutive_429),
  }
}

export function recordModelAttempt(db: DatabaseSync, task: TurnV2, execution: ModelExecution, provider: string | null, now: number) {
  return Boolean(db.prepare(`
    INSERT INTO model_arm_attempts (turn_id, attempt_no, task_bucket, model_id, thought_level, routing_mode, provider_version, started_at_ms)
    SELECT id, ?, ?, ?, ?, ?, ?, ? FROM turns WHERE id = ? AND generation = ? AND run_epoch = ? AND execution_status = 'running'
    ON CONFLICT DO NOTHING
  `).run(execution.attemptNo, ...armKey(execution), execution.routingMode, provider, now, task.id, task.generation, task.runEpoch).changes)
}

export function reconcileModelFeedback(db: DatabaseSync, turnId: string, signal: Signal, now: number, attemptNo?: number) {
  const row = db.prepare(`
    SELECT * FROM model_arm_attempts WHERE turn_id = ? AND (? IS NULL OR attempt_no = ?) ORDER BY attempt_no DESC LIMIT 1
  `).get(turnId, attemptNo ?? null, attemptNo ?? null)
  if (!row) return false
  const arm = { taskBucket: row.task_bucket as TaskBucket, modelId: String(row.model_id), thoughtLevel: String(row.thought_level) }
  const stats = modelArmStats(db, arm)
  const limited = signal === 'rate_limited'
  const reward = signal === 'completed' || signal === 'downloaded'
  const delta = limited ? 0 : signal === 'corrected' ? -1.5 : reward ? 1 : -1
  const samples = stats.sample_count + Number(!limited)
  const event = db.prepare(`
    INSERT INTO model_arm_feedback (turn_id, attempt_no, signal_kind, score_delta, sample_no, recorded_at_ms)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
  `).run(turnId, Number(row.attempt_no), signal, delta, samples, now)
  if (!event.changes) return false

  const completion = signal === 'corrected' ? db.prepare(`
    SELECT sample_no FROM model_arm_feedback WHERE turn_id = ? AND attempt_no = ? AND signal_kind = 'completed'
  `).get(turnId, Number(row.attempt_no)) : undefined
  const retract = completion ? gamma ** (samples - Number(completion.sample_no)) : 0
  const alpha = limited ? stats.alpha : 1 + Math.max(0, gamma * (stats.alpha - 1) + Math.max(0, delta) - retract)
  const beta = limited ? stats.beta : 1 + gamma * (stats.beta - 1) + Math.max(0, -delta)
  const latency = signal === 'completed'
    ? 0.8 * stats.latency_ema_ms + 0.2 * Math.max(0, now - Number(row.started_at_ms)) : stats.latency_ema_ms
  const consecutive = limited ? Math.min(16, stats.consecutive_429 + 1) : signal === 'completed' ? 0 : stats.consecutive_429
  const cooldown = limited ? Math.max(stats.cooldown_until_ms, now + Math.min(900_000, 15_000 * 2 ** (consecutive - 1)))
    : stats.cooldown_until_ms
  db.prepare(`
    INSERT INTO model_arm_stats (task_bucket, model_id, thought_level, alpha, beta, latency_ema_ms, sample_count, cooldown_until_ms, consecutive_429, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (task_bucket, model_id, thought_level) DO UPDATE SET
      alpha = excluded.alpha, beta = excluded.beta, latency_ema_ms = excluded.latency_ema_ms,
      sample_count = excluded.sample_count, cooldown_until_ms = excluded.cooldown_until_ms,
      consecutive_429 = excluded.consecutive_429, updated_at_ms = excluded.updated_at_ms
  `).run(...armKey(arm), alpha, beta, latency, samples, cooldown, consecutive, now)
  return true
}

export function preferredSessionArm(db: DatabaseSync, sessionId: string, taskBucket: TaskBucket): ModelArm | undefined {
  const row = db.prepare(`
    SELECT a.model_id, a.thought_level FROM model_arm_attempts a
    JOIN turns t ON t.id = a.turn_id
    WHERE t.session_id = ? AND a.task_bucket = ? AND t.execution_status = 'completed'
      AND NOT EXISTS (
        SELECT 1 FROM model_arm_feedback f
        WHERE f.turn_id = a.turn_id AND f.attempt_no = a.attempt_no AND f.signal_kind IN ('corrected', 'rate_limited', 'failed')
      )
    ORDER BY a.started_at_ms DESC LIMIT 1
  `).get(sessionId, taskBucket)
  if (!row) return
  return { modelId: String(row.model_id), thoughtLevel: String(row.thought_level) }
}

export function modelArmCostPressure(db: DatabaseSync, arm: BucketArm): number {
  const rows = db.prepare(`
    SELECT t.usage FROM model_arm_attempts a
    JOIN turns t ON t.id = a.turn_id
    WHERE a.task_bucket = ? AND a.model_id = ? AND a.thought_level = ? AND t.usage IS NOT NULL
    ORDER BY a.started_at_ms DESC LIMIT 10
  `).all(...armKey(arm))
  const costs: number[] = []
  for (const row of rows) {
    if (typeof row.usage !== 'string') continue
    try {
      const usage = JSON.parse(row.usage) as Record<string, unknown>
      const input = typeof usage.inputTokens === 'number' ? usage.inputTokens : undefined
      const output = typeof usage.outputTokens === 'number' ? usage.outputTokens : undefined
      const cached = typeof usage.cachedReadTokens === 'number' ? usage.cachedReadTokens
        : typeof usage.cachedInputTokens === 'number' ? usage.cachedInputTokens : 0
      if (input === undefined && output === undefined) continue
      costs.push((input ?? 0) + 0.1 * cached + 4 * (output ?? 0))
    } catch { continue }
  }
  if (!costs.length) return 0
  const mean = costs.reduce((sum, value) => sum + value, 0) / costs.length
  return Math.min(0.85, Math.max(0, mean / 120_000))
}

export function rateLimitModel(db: DatabaseSync, turnId: string, attemptNo: number, now: number) {
  return transaction(db, () => reconcileModelFeedback(db, turnId, 'rate_limited', now, attemptNo))
}

export function recordReportDownload(db: DatabaseSync, sessionId: string, attachmentId: string, now: number) {
  return transaction(db, () => {
    const row = db.prepare(`
      SELECT t.id FROM attachments a JOIN turns t ON t.id = a.turn_id JOIN messages m ON m.id = a.message_id
      WHERE a.id = ? AND a.origin = 'report' AND a.stored = 1 AND a.session_id = ?
        AND m.turn_id = t.id AND m.kind = 'worker_result' AND t.execution_status = 'completed'
    `).get(attachmentId, sessionId)
    if (typeof row?.id === 'string') reconcileModelFeedback(db, row.id, 'downloaded', now)
  })
}
