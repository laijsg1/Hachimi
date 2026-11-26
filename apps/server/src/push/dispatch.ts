import { createHash } from 'node:crypto'
import type { openDatabase } from '../db/database.ts'
import { deleteStalePushToken, listPushTokens, pushPermissionExpiry } from '../db/outbox.ts'
import type { ClaimedDelivery, PushOutcome } from '../db/outbox.ts'
import type { ApnsClient, PushNotification } from './apns.ts'

const titles = { permission: '需要操作确认', scheduled_reminder: '定时提醒', done: '任务已完成', heartbeat: '巡检通知' }
const deadReasons = new Set(['BadDeviceToken', 'Unregistered', 'ExpiredToken', 'DeviceTokenNotForTopic'])
const permanentReasons = new Set(['PayloadTooLarge', 'Forbidden'])

type DispatchResult = { outcome: PushOutcome; retry?: boolean }

function notification(delivery: ClaimedDelivery, expiresAtMs?: number): PushNotification {
  const kind = delivery.kind
  const payload: unknown = JSON.parse(delivery.payload)
  const supplied = typeof payload === 'object' && payload && 'text' in payload && typeof payload.text === 'string'
    ? Array.from(payload.text).slice(0, 480).join('') : ''
  const text = kind === 'permission' ? '打开 Dot 查看待确认操作'
    : kind === 'done' ? '打开 Dot 查看任务结果' : supplied || '打开 Dot 查看详情'
  return { id: delivery.id, kind, sessionId: delivery.session_id, eventId: delivery.dedupe_key, title: titles[kind], text, expiresAtMs }
}

function active(hasActiveApp: () => boolean) {
  try {
    return hasActiveApp() === true
  } catch {
    return false
  }
}

export async function dispatchPush(db: ReturnType<typeof openDatabase>, client: ApnsClient | undefined,
  delivery: ClaimedDelivery, hasActiveApp: () => boolean,
): Promise<DispatchResult> {
  const { kind, dedupe_key: eventId, receipts } = delivery
  if ((kind === 'done' || kind === 'heartbeat') && active(hasActiveApp)) {
    return { outcome: { result: 'suppressed', reason: 'active-ui-client' } }
  }
  const expiresAtMs = kind === 'permission' ? pushPermissionExpiry(db, eventId, Date.now()) : undefined
  if (kind === 'permission' && expiresAtMs === undefined) {
    return { outcome: { result: 'suppressed', reason: 'permission-inactive' } }
  }
  const tokens = listPushTokens(db).map((token) => ({
    token, fingerprint: createHash('sha256').update(token.token).digest('hex'),
  })).filter(({ fingerprint }) => !receipts.has(fingerprint))
  if (!client && tokens.length) return { outcome: { result: 'failed', reason: 'apns-not-configured' }, retry: true }

  const alert = notification(delivery, expiresAtMs)
  const signal = AbortSignal.timeout(8000)
  const transientErrors = client ? await Promise.all(tokens.map(async ({ token, fingerprint }) => {
    try {
      const { status, reason } = await client.send(token.token, alert, signal)
      if (status === 200) {
        receipts.set(fingerprint, { result: 'accepted' })
        return
      }
      const detail = reason || 'HTTP ' + status
      const dead = status === 410 || deadReasons.has(reason)
      if (dead) deleteStalePushToken(db, token)
      if (dead || status === 413 || permanentReasons.has(reason)) {
        receipts.set(fingerprint, { result: 'rejected', reason: detail })
        return
      }
      return detail
    } catch {
      return signal.aborted ? 'batch-timeout' : 'transport-error'
    }
  })) : []

  const transient = transientErrors.filter((error) => error !== undefined)
  const results = [...receipts.values()]
  const accepted = results.filter(({ result }) => result === 'accepted').length
  const failures = results.flatMap((receipt) => receipt.result === 'rejected' ? [receipt.reason] : []).concat(transient)
  if (!failures.length) return { outcome: accepted ? { result: 'sent', tokens: accepted } : { result: 'no_tokens' } }
  const reason = [...new Set(failures)].join(', ')
  const outcome: PushOutcome = accepted
    ? { result: 'partial', tokens: accepted + failures.length, delivered: accepted, reason }
    : { result: 'failed', reason }
  return { outcome, retry: transient.length > 0 }
}
