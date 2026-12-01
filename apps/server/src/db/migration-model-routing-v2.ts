import type { DatabaseSync } from 'node:sqlite'

export const modelRoutingV2Version = 17

function replayMergedArmStats(db: DatabaseSync) {
  const arms = db.prepare(`
    SELECT model_id, thought_level FROM model_arm_stats_v16
    GROUP BY model_id, thought_level HAVING count(*) > 1
  `).all()
  const feedback = db.prepare(`
    SELECT f.rowid AS feedback_id, f.turn_id, f.attempt_no, f.signal_kind, f.recorded_at_ms, a.started_at_ms
    FROM model_arm_feedback f JOIN model_arm_attempts a USING (turn_id, attempt_no)
    WHERE a.model_id = ? AND a.thought_level = ?
    ORDER BY f.rowid ASC
  `)
  const completed = db.prepare(`
    SELECT sample_no FROM model_arm_feedback
    WHERE turn_id = ? AND attempt_no = ? AND signal_kind = 'completed' AND rowid < ?
  `)
  const renumber = db.prepare('UPDATE model_arm_feedback SET sample_no = ? WHERE rowid = ?')
  const insert = db.prepare(`
    INSERT INTO model_arm_stats (model_id, thought_level, alpha, beta, latency_ema_ms, sample_count, cooldown_until_ms, consecutive_429, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  // Freeze the v16 recurrence so later changes to live routing cannot affect this replay.
  const gamma = 0.98
  for (const arm of arms) {
    const modelId = String(arm.model_id)
    const thoughtLevel = String(arm.thought_level)
    let alpha = 2
    let beta = 1
    let latency = 15_000
    let samples = 0
    let cooldown = 0
    let consecutive = 0
    let updatedAt = 0
    for (const event of feedback.all(modelId, thoughtLevel)) {
      const id = Number(event.feedback_id)
      const signal = event.signal_kind
      const now = Number(event.recorded_at_ms)
      updatedAt = now
      if (signal === 'rate_limited') {
        consecutive = Math.min(16, consecutive + 1)
        cooldown = Math.max(cooldown, now + Math.min(900_000, 15_000 * 2 ** (consecutive - 1)))
      } else {
        samples++
        const reward = signal === 'completed' || signal === 'downloaded'
        const delta = signal === 'corrected' ? -1.5 : reward ? 1 : -1
        // A completion can only be retracted once it has been replayed and renumbered.
        const completion = signal === 'corrected' ? completed.get(String(event.turn_id), Number(event.attempt_no), id) : undefined
        const retract = completion ? gamma ** (samples - Number(completion.sample_no)) : 0
        alpha = 1 + Math.max(0, gamma * (alpha - 1) + Math.max(0, delta) - retract)
        beta = 1 + gamma * (beta - 1) + Math.max(0, -delta)
        if (signal === 'completed') {
          latency = 0.8 * latency + 0.2 * Math.max(0, now - Number(event.started_at_ms))
          consecutive = 0
        }
      }
      renumber.run(samples, id)
    }
    insert.run(modelId, thoughtLevel, alpha, beta, latency, samples, cooldown, consecutive, updatedAt)
  }
}

export function modelRoutingV2Schema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE model_arm_stats RENAME TO model_arm_stats_v16;
    CREATE TABLE model_arm_stats (
      model_id TEXT NOT NULL,
      thought_level TEXT NOT NULL DEFAULT '',
      alpha REAL NOT NULL DEFAULT 2.0 CHECK (alpha > 0),
      beta REAL NOT NULL DEFAULT 1.0 CHECK (beta > 0),
      latency_ema_ms REAL NOT NULL DEFAULT 15000 CHECK (latency_ema_ms >= 0),
      sample_count INTEGER NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
      cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
      consecutive_429 INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (model_id, thought_level)
    ) STRICT;

    INSERT INTO model_arm_stats (model_id, thought_level, alpha, beta, latency_ema_ms, sample_count, cooldown_until_ms, consecutive_429, updated_at_ms)
    SELECT model_id, thought_level, alpha, beta, latency_ema_ms, sample_count, cooldown_until_ms, consecutive_429, updated_at_ms
    FROM model_arm_stats_v16
    WHERE (model_id, thought_level) IN (
      SELECT model_id, thought_level FROM model_arm_stats_v16
      GROUP BY model_id, thought_level HAVING count(*) = 1
    );
  `)
  replayMergedArmStats(db)
  db.exec(`
    ALTER TABLE model_arm_attempts DROP COLUMN task_bucket;
    ALTER TABLE turn_inputs DROP COLUMN task_bucket;
    PRAGMA user_version = ${modelRoutingV2Version};
  `)
}
