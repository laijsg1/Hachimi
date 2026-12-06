import { openDatabase } from '../../../../apps/server/src/db/database.ts'

export function routerBatchMemberIds(database: string, leaderId: string) {
  using db = openDatabase(database)
  return db.prepare('SELECT message_id FROM router_batch_members WHERE leader_id = ? ORDER BY seq')
    .all(leaderId)
    .map(({ message_id }) => String(message_id))
}
