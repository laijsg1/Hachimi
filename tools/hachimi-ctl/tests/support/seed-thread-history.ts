import { openDatabase, transaction } from '../../../../apps/server/src/db/database.ts'
import { insertTimelineMessage } from '../../../../apps/server/src/db/sessions.ts'

export function seedThreadHistory(database: string, sessionId: string, title: string, count: number) {
  using db = openDatabase(database)
  transaction(db, () => {
    for (let index = 1; index <= count; index++) {
      insertTimelineMessage(db, {
        id: sessionId + '-history-' + index, sessionId, turnId: null, localId: null,
        role: 'assistant', text: title + ' 滚动记录 ' + index, attachments: [], createdAtMs: Date.now(),
      })
    }
    insertTimelineMessage(db, {
      id: sessionId + '-code', sessionId, turnId: null, localId: null,
      role: 'assistant', text: '```text\n' + 'column '.repeat(40) + '\n```', attachments: [], createdAtMs: Date.now(),
    })
  })
}

export function ageThread(database: string, sessionId: string) {
  using db = openDatabase(database)
  db.prepare('UPDATE task_threads SET last_active_at_ms = ? WHERE session_id = ?')
    .run(Date.now() - 8 * 86_400_000, sessionId)
}
