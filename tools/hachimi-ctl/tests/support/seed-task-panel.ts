import { randomUUID } from 'node:crypto'
import { openDatabase } from '../../../../apps/server/src/db/database.ts'
import { admitPrimaryMessage } from '../../../../apps/server/src/db/primary-admission.ts'
import { admitRoutine } from '../../../../apps/server/src/db/routine-admission.ts'
import { saveRoutine } from '../../../../apps/server/src/db/routines.ts'

export function seedTaskPanelOverflow(database: string, options: { routines: number; routerMessages: number }) {
  using db = openDatabase(database)
  const active = db.prepare("SELECT session_id, run_epoch FROM turns WHERE source = 'router' ORDER BY rowid DESC LIMIT 1").get()
  if (typeof active?.session_id !== 'string' || typeof active?.run_epoch !== 'string') {
    throw new Error('未找到主会话活跃 Router 回合')
  }
  const sessionId = active.session_id
  const runEpoch = active.run_epoch
  const maxRow = db.prepare('SELECT coalesce(max(queued_at_ms), 0) AS max_queued_at_ms FROM turns').get()
  let now = Math.max(Date.now(), Number(maxRow?.max_queued_at_ms ?? 0) + 1)

  for (let i = 1; i <= options.routines; i++) {
    const routineId = randomUUID()
    const name = '面板例程 ' + String(i).padStart(2, '0')
    const createdAtMs = now++
    saveRoutine(db, {
      id: routineId,
      sessionId,
      name,
      prompt: '面板例程检查 ' + name,
      expression: '0 9 * * *',
      timeZone: 'UTC',
      enabled: true,
      createdAtMs,
      updatedAtMs: createdAtMs,
      nextRunAtMs: createdAtMs + 86_400_000,
      deletedAtMs: null,
      lastRunAtMs: null,
      lastStatus: null,
    })
    const admitted = admitRoutine(db, sessionId, routineId, { kind: 'manual', key: randomUUID() }, runEpoch, createdAtMs)
    if (!admitted?.task) throw new Error('未能创建例程排队任务: ' + name)
  }

  for (let i = 0; i < options.routerMessages; i++) {
    const result = admitPrimaryMessage(db, sessionId, {
      localId: randomUUID(),
      text: '新增 Router 回合 ' + i,
    }, {
      now: now++,
      runEpoch,
      deterministic: false,
      desktop: false,
      maxPromptBytes: 100_000,
    })
    if (result.result !== 'created') throw new Error('未能创建 Router 排队消息: ' + i)
  }
}
