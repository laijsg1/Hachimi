import { randomUUID } from 'node:crypto'
import { ambientGrants } from '../db/ambient.ts'
import type { AmbientDatabase, AmbientGrant } from '../db/ambient.ts'
import type { BackfillState } from '../db/ambient-backfill.ts'
import { transaction } from '../db/database.ts'
import { readState, saveState } from '../db/runtime-state.ts'
import { insertTimelineMessage } from '../db/sessions.ts'
import { ambientGrantLabel } from './ambient-sources.ts'

function sourceLabel(grant: AmbientGrant) {
  return grant.connectorKind === 'chat' ? ambientGrantLabel(grant) : ambientGrantLabel({ ...grant, label: '数据源' })
}

export function publishPendingInvites(db: AmbientDatabase, sessionId: string, now: number) {
  return transaction(db, () => ambientGrants(db).flatMap((grant) => {
    if (grant.lastStatus !== 'invited') return []
    const key = 'ambient.invite.' + grant.id
    const generation = String(grant.grantGeneration)
    if (readState(db, key) === generation) return []
    saveState(db, key, generation)
    const text = '已连接「' + sourceLabel(grant) + '」，支持后台只读感知与近 60 天历史回扫。可在下方卡片直接批准或暂不开启，不会执行任何写入操作。'
    return [insertTimelineMessage(db, { id: randomUUID(), sessionId, turnId: null, localId: null, role: 'system',
      kind: 'system_notice', text, attachments: [], createdAtMs: now })]
  }))
}

export function writeBackfillSummary(db: AmbientDatabase, sessionId: string, grant: AmbientGrant, state: BackfillState, now: number) {
  const { status, stats, summarySent, themes } = state
  if (summarySent || status === 'running' || status === 'error' || !stats.newWatches && !stats.updatedWatches) return
  const date = (value: number) => new Date(value).toISOString().slice(0, 10)
  const coverage = stats.coveredFromMs !== null && stats.coveredToMs !== null
    ? (status === 'completed' ? '已完整扫描 ' : '已读取日期范围 ') + date(stats.coveredFromMs) + ' 至 ' + date(stats.coveredToMs) + '。' : '当前切片只扫描了部分结果。'
  const reason = status === 'budget_truncated' ? '已达到本次回扫或当日的用量上限。'
    : status === 'source_limited' ? '数据源仅提供有限结果。' : ''
  const text = '我回扫了「' + sourceLabel(grant) + '」，新增 ' + stats.newWatches + ' 个关注主题，更新 ' + stats.updatedWatches + ' 个。'
    + coverage + reason + '\n\n' + themes.map((theme) => '- ' + theme).join('\n') + '\n\n不再关注的主题可在设置中取消追踪。'
  const message = insertTimelineMessage(db, { id: randomUUID(), sessionId, turnId: null, localId: null,
    role: 'assistant', text, attachments: [], createdAtMs: now })
  state.summarySent = true
  return message
}
