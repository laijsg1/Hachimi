import { openDatabase, transaction } from '../../../../apps/server/src/db/database.ts'
import { insertTimelineMessage } from '../../../../apps/server/src/db/sessions.ts'

export function seedHistory(database: string, sessionId: string, count: number) {
  using db = openDatabase(database)
  transaction(db, () => {
    for (let index = 1; index <= count; index++) {
      insertTimelineMessage(db, {
        id: 'sqlite-history-' + index, sessionId, turnId: null, localId: null,
        role: 'user', text: 'SQLite 历史消息 ' + index, attachments: [], createdAtMs: index,
      })
    }
  })
}
