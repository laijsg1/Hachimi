import type { ModelUsageQuery } from '@hachimi/protocol'
import { readModelUsageSummary } from '../db/model-usage-summary.ts'
import type { openDatabase } from '../db/database.ts'

export function getModelUsageSummary(db: ReturnType<typeof openDatabase>, input: Omit<ModelUsageQuery, 'groupBy'> & {
  groupBy?: ModelUsageQuery['groupBy']
}) {
  return readModelUsageSummary(db, { ...input, groupBy: input.groupBy ?? 'role,model' })
}
