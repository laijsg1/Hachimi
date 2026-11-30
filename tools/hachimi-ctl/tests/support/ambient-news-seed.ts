import { getAmbientGrant } from '../../../../apps/server/src/db/ambient.ts'
import { commitAmbientPage } from '../../../../apps/server/src/db/ambient-watch.ts'
import { openDatabase } from '../../../../apps/server/src/db/database.ts'
import { planPublicSearch } from '../../../../apps/server/src/services/ambient-query.ts'

export function seedPendingNews(database: string, grantId: string, now: number) {
  using db = openDatabase(database)
  const grant = getAmbientGrant(db, grantId)!
  const plan = planPublicSearch('news', 'Open source thermal calibration')!
  if (!commitAmbientPage(db, grant, { cursor: grant.cursor, objects: [{
    id: 'older-client-news', version: 'v1', summary: 'Only public terms', question: {
      ...plan, title: 'Public engineering news', userContextAnchor: 'Private test detail',
      kind: 'unanswered_question', approvalStatus: 'pending_approval',
    },
  }] }, now)) throw new Error('Could not seed the pending news watch')
  return plan
}
