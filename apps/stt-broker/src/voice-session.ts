import type { ProviderName, SttStore } from './db/store-types.ts'
import { object, string, toUint8Array, unrefTimer } from './json.ts'
import {
  connectUpstreamProvider,
  type ConnectUpstream,
  type UpstreamSession,
  type VoiceServerFrame,
  type VoiceStreamErrorCode,
} from './upstream.ts'
import type { WorkerWebSocket } from './worker-types.ts'

const maxFrameBytes = 1024 * 1024
const stopSafetyTimeoutMs = 6_500
const sampleRate = 24000 as const
const bytesPerSecond = sampleRate * 2
const maxPreReadyBufferBytes = bytesPerSecond * 3

export type ProviderBudgetConfig = {
  apiKey?: string
  origin?: string
  monthlyCapCents: number
  centsPerMinute: number
}

export type VoiceSessionEnv = {
  store: SttStore
  providers: ProviderName[]
  providerConfig: Record<ProviderName, ProviderBudgetConfig>
  maxSessionSeconds: number
  maxDailyDeviceSeconds: number
  maxDailyGlobalSeconds: number
  leaseTtlMs: number
  connectUpstream?: ConnectUpstream
  now: () => number
}

function isFallbackEligible(code: VoiceStreamErrorCode): boolean {
  return code === 'rate-limited' || code === 'unavailable' || code === 'network' || code === 'quota-exceeded'
}

export async function runVoiceSession(
  env: VoiceSessionEnv,
  clientWs: WorkerWebSocket,
  installationId: string,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
  const sessionId = crypto.randomUUID()
  const maxSessionBytes = env.maxSessionSeconds * bytesPerSecond
  const bufferedChunks: Uint8Array[] = []
  let bufferedBytes = 0
  let phase: 'connecting' | 'streaming' | 'stopping' | 'closed' = 'connecting'
  let stopRequestedDuringConnect = false
  let upstreamStarted = false
  let receivedPcmBytes = 0
  let leaseAcquired = false
  let settled = false
  let upstream: UpstreamSession | null = null
  let stopTimer: ReturnType<typeof setTimeout> | undefined
  let resolveSessionDone!: () => void
  const sessionDone = new Promise<void>((resolve) => { resolveSessionDone = resolve })

  let activeReservation: {
    provider: ProviderName
    dayUtc: string
    monthUtc: string
    reservedSeconds: number
    reservedCents: number
    centsPerMinute: number
  } | null = null

  function isClosed(): boolean {
    return phase === 'closed'
  }

  function sendFrame(frame: VoiceServerFrame) {
    if (phase === 'closed') return
    try { clientWs.send(JSON.stringify(frame)) } catch { /* Socket may be closed. */ }
  }

  function schedule(promise: Promise<unknown>) {
    const safe = promise.catch(() => undefined)
    waitUntil?.(safe)
    return safe
  }

  function settleOnce() {
    if (settled) return Promise.resolve()
    settled = true
    if (activeReservation) {
      const res = activeReservation
      activeReservation = null
      leaseAcquired = false
      return schedule(env.store.settleQuota({
        installationId,
        sessionId,
        provider: res.provider,
        dayUtc: res.dayUtc,
        monthUtc: res.monthUtc,
        reservedSeconds: res.reservedSeconds,
        reservedCents: res.reservedCents,
        receivedPcmBytes: upstreamStarted ? receivedPcmBytes : 0,
        sampleRate,
        centsPerMinute: res.centsPerMinute,
        releaseLease: true,
      }))
    }
    if (leaseAcquired) {
      leaseAcquired = false
      return schedule(env.store.releaseSessionLease(installationId, sessionId))
    }
    return Promise.resolve()
  }

  function closeSession(errorCode?: VoiceStreamErrorCode) {
    if (phase === 'closed') return
    if (errorCode) sendFrame({ type: 'error', code: errorCode })
    phase = 'closed'
    if (stopTimer !== undefined) {
      clearTimeout(stopTimer)
      stopTimer = undefined
    }
    bufferedChunks.length = 0
    bufferedBytes = 0
    const currentUpstream = upstream
    upstream = null
    currentUpstream?.close()
    try { clientWs.close(1000) } catch { /* Socket may already be closed. */ }
    void settleOnce().finally(resolveSessionDone)
  }

  function beginStop() {
    if (phase === 'closed' || phase === 'stopping') return
    if (phase === 'connecting') {
      stopRequestedDuringConnect = true
      return
    }
    phase = 'stopping'
    stopTimer = setTimeout(() => {
      if (phase === 'closed') return
      sendFrame({ type: 'done' })
      closeSession()
    }, stopSafetyTimeoutMs)
    unrefTimer(stopTimer)
    upstream?.stop()
  }

  function pushPreReadyAudio(chunk: Uint8Array) {
    let next = chunk
    if (next.byteLength > maxPreReadyBufferBytes) {
      const drop = next.byteLength - maxPreReadyBufferBytes
      const aligned = drop + (drop % 2)
      next = next.subarray(Math.min(aligned, next.byteLength))
      bufferedChunks.length = 0
      bufferedBytes = 0
    }
    if (next.byteLength === 0) return
    bufferedChunks.push(next)
    bufferedBytes += next.byteLength
    while (bufferedBytes > maxPreReadyBufferBytes && bufferedChunks.length > 0) {
      const dropped = bufferedChunks.shift()
      if (dropped) bufferedBytes -= dropped.byteLength
    }
  }

  let messageQueue: Promise<void> = Promise.resolve()

  function handleClientMessage(data: string | ArrayBuffer | ArrayBufferView) {
    if (phase === 'closed') return
    if (typeof data === 'string') {
      let parsed: unknown
      try { parsed = JSON.parse(data) } catch {
        closeSession('unavailable')
        return
      }
      const frame = object(parsed)
      const type = string(frame?.type)
      if (type === 'cancel') {
        closeSession()
        return
      }
      if (type === 'stop') {
        beginStop()
        return
      }
      if (type === 'start') {
        const rate = frame?.sampleRate
        if (rate !== undefined && rate !== 24000 && rate !== 16000) closeSession('unavailable')
        return
      }
      closeSession('unavailable')
      return
    }

    const chunk = toUint8Array(data)
    if (!chunk || chunk.byteLength === 0) return
    if (chunk.byteLength > maxFrameBytes) {
      closeSession('unavailable')
      return
    }
    if (phase === 'stopping') return

    const remaining = maxSessionBytes - receivedPcmBytes
    if (remaining <= 0) {
      beginStop()
      return
    }
    let accepted = chunk
    if (chunk.byteLength > remaining) {
      const aligned = remaining - (remaining % 2)
      accepted = aligned >= 2 ? chunk.subarray(0, aligned) : new Uint8Array(0)
    }
    if (accepted.byteLength > 0) {
      receivedPcmBytes += accepted.byteLength
      if (phase === 'connecting') pushPreReadyAudio(accepted)
      else if (phase === 'streaming') upstream?.sendAudio(accepted)
    }
    if (chunk.byteLength >= remaining) {
      beginStop()
    }
  }

  clientWs.addEventListener('message', (event) => {
    if (phase === 'closed') return
    const payload = event.data
    if (typeof Blob !== 'undefined' && payload instanceof Blob) {
      messageQueue = messageQueue
        .then(() => payload.arrayBuffer())
        .then((buf) => handleClientMessage(buf))
        .catch(() => closeSession('unavailable'))
      return
    }
    messageQueue = messageQueue.then(() => {
      handleClientMessage(payload as string | ArrayBuffer | ArrayBufferView)
    })
  })

  clientWs.addEventListener('close', () => closeSession())
  clientWs.addEventListener('error', () => closeSession())
  try { clientWs.binaryType = 'arraybuffer' } catch { /* Some runtimes expose binaryType as read-only. */ }
  clientWs.accept()

  try {
    const acquired = await env.store.acquireSessionLease(installationId, sessionId, env.now(), env.leaseTtlMs)
    if (!acquired) {
      closeSession('rate-limited')
      await sessionDone
      return
    }
    if (isClosed()) {
      await env.store.releaseSessionLease(installationId, sessionId).catch(() => undefined)
      return
    }
    leaseAcquired = true

    let lastError: VoiceStreamErrorCode = 'unavailable'
    for (const provider of env.providers) {
      const cfg = env.providerConfig[provider]
      const apiKey = cfg.apiKey
      if (!apiKey) continue
      const nowIso = new Date(env.now()).toISOString()
      const dayUtc = nowIso.slice(0, 10)
      const monthUtc = nowIso.slice(0, 7)

      const reserved = await env.store.reserveQuota({
        installationId,
        provider,
        dayUtc,
        monthUtc,
        maxSessionSeconds: env.maxSessionSeconds,
        maxDailyDeviceSeconds: env.maxDailyDeviceSeconds,
        maxDailyGlobalSeconds: env.maxDailyGlobalSeconds,
        monthlyCapCents: cfg.monthlyCapCents,
        centsPerMinute: cfg.centsPerMinute,
      })
      if (!reserved.ok) {
        if (isClosed()) {
          await settleOnce()
          return
        }
        if (reserved.reason === 'monthly_budget_cap') {
          lastError = 'quota-exceeded'
          continue
        }
        closeSession('quota-exceeded')
        await sessionDone
        return
      }

      if (isClosed()) {
        await env.store.settleQuota({
          installationId,
          sessionId,
          provider,
          dayUtc,
          monthUtc,
          reservedSeconds: reserved.reservedSeconds,
          reservedCents: reserved.reservedCents,
          receivedPcmBytes: 0,
          sampleRate,
          centsPerMinute: cfg.centsPerMinute,
          releaseLease: true,
        }).catch(() => undefined)
        leaseAcquired = false
        settled = true
        return
      }

      activeReservation = {
        provider,
        dayUtc,
        monthUtc,
        reservedSeconds: reserved.reservedSeconds,
        reservedCents: reserved.reservedCents,
        centsPerMinute: cfg.centsPerMinute,
      }

      const conn = await connectUpstreamProvider({
        provider,
        apiKey,
        sampleRate,
        origin: cfg.origin,
        connectUpstream: env.connectUpstream,
        onEvent(event) {
          if (phase === 'closed') return
          if (event.type === 'done') {
            sendFrame({ type: 'done' })
            closeSession()
            return
          }
          if (event.type === 'error') {
            closeSession(event.code)
            return
          }
          sendFrame(event)
        },
      })

      if (!conn.ok) {
        const failedRes = activeReservation
        activeReservation = null
        await env.store.settleQuota({
          installationId,
          sessionId,
          provider: failedRes.provider,
          dayUtc: failedRes.dayUtc,
          monthUtc: failedRes.monthUtc,
          reservedSeconds: failedRes.reservedSeconds,
          reservedCents: failedRes.reservedCents,
          receivedPcmBytes: 0,
          sampleRate,
          centsPerMinute: failedRes.centsPerMinute,
          releaseLease: false,
        }).catch(() => undefined)
        lastError = conn.code
        if (isClosed()) {
          await settleOnce()
          return
        }
        if (isFallbackEligible(conn.code)) continue
        closeSession(conn.code)
        await sessionDone
        return
      }

      if (isClosed()) {
        conn.session.close()
        await settleOnce()
        return
      }

      upstream = conn.session
      upstreamStarted = true
      phase = 'streaming'
      sendFrame({ type: 'ready', sessionId, provider, source: 'broker', sampleRate })
      for (const chunk of bufferedChunks.splice(0)) {
        upstream.sendAudio(chunk)
      }
      bufferedBytes = 0
      if (stopRequestedDuringConnect || receivedPcmBytes >= maxSessionBytes) {
        beginStop()
      }
      await sessionDone
      return
    }

    closeSession(lastError)
    await sessionDone
  } catch {
    closeSession('unavailable')
    await sessionDone
  }
}
