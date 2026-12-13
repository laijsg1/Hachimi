import { createHash } from 'node:crypto'
import { readAmbientAlertPushPreview } from '../db/ambient-alert-meta.ts'
import type { openDatabase } from '../db/database.ts'
import {
  deliveryAmbientVariant, deliveryTaskSessionId, deleteStalePushToken, hasActivePushToken, listPushTokens, pushPermissionExpiry,
} from '../db/outbox.ts'
import type { ClaimedDelivery, PushOutcome } from '../db/outbox.ts'
import type { ApnsClient } from './apns.ts'

const deadReasons = new Set(['BadDeviceToken', 'Unregistered', 'ExpiredToken', 'DeviceTokenNotForTopic'])
const permanentReasons = new Set(['PayloadTooLarge', 'Forbidden'])
const staleDeliveryTtlMs = 24 * 3_600_000

type DispatchResult = { outcome: PushOutcome; retry?: boolean }

function active(hasActiveApp: () => boolean) {
  try {
    return hasActiveApp() === true
  } catch {
    return false
  }
}

export async function dispatchPush(db: ReturnType<typeof openDatabase>, client: ApnsClient | 'disabled' | undefined,
  delivery: ClaimedDelivery, hasActiveApp: () => boolean, ambientLive?: (messageId: string) => boolean,
  now: () => number = Date.now,
): Promise<DispatchResult> {
  const { kind, dedupe_key: eventId, receipts } = delivery
  const canSend = kind === 'ambient' ? () => ambientLive?.(eventId) === true : undefined
  if (canSend && !canSend()) return { outcome: { result: 'suppressed', reason: 'ambient-inactive' } }
  if ((kind === 'done' || kind === 'heartbeat' || kind === 'ambient') && active(hasActiveApp)) {
    return { outcome: { result: 'suppressed', reason: 'active-ui-client' } }
  }
  const expiresAtMs = kind === 'permission' ? pushPermissionExpiry(db, eventId, now()) : undefined
  if (kind === 'permission' && expiresAtMs === undefined) {
    return { outcome: { result: 'suppressed', reason: 'permission-inactive' } }
  }
  if (kind !== 'permission' && delivery.attempts > 1 && now() - delivery.created_at_ms > staleDeliveryTtlMs) {
    return { outcome: { result: 'suppressed', reason: 'stale-delivery' } }
  }
  const tokens = listPushTokens(db).map((token) => ({
    token, fingerprint: createHash('sha256').update(token.token).digest('hex'),
  })).filter(({ fingerprint }) => !receipts.has(fingerprint))
  if (client === 'disabled') {
    return tokens.length
      ? { outcome: { result: 'suppressed', reason: 'push-disabled' } }
      : { outcome: { result: 'no_tokens' } }
  }
  if (!client && tokens.length) return { outcome: { result: 'failed', reason: 'apns-not-configured' }, retry: true }

  const taskSessionId = deliveryTaskSessionId(delivery)
  const variant = deliveryAmbientVariant(delivery)
  const alertPreview = kind === 'ambient' && variant === 'alert' ? readAmbientAlertPushPreview(db, eventId) : undefined
  const baseAlert = {
    id: delivery.id, kind, sessionId: delivery.session_id, eventId, expiresAtMs,
    ...(taskSessionId && { taskSessionId }),
    ...(variant && { variant }),
    ...(alertPreview && { alertPreview }),
  }
  const signal = AbortSignal.timeout(8000)
  const activeClient = client
  const transientErrors = activeClient ? await Promise.all(tokens.map(async ({ token, fingerprint }) => {
    const tokenActive = () => hasActivePushToken(db, token.token, token.updated_at_ms)
    const tokenCanSend = () => tokenActive() && (!canSend || canSend())
    try {
      const tokenAlert = { ...baseAlert, locale: token.locale }
      const { status, reason } = await activeClient.send(token.token, tokenAlert, signal, tokenCanSend)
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
      if (!tokenActive()) return
      return signal.aborted ? 'batch-timeout' : 'transport-error'
    }
  })) : []

  if (canSend && !receipts.size && !canSend()) return { outcome: { result: 'suppressed', reason: 'ambient-inactive' } }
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
