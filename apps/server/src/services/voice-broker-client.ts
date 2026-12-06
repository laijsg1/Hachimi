import type { openDatabase } from '../db/database.ts'
import { voiceServerFrameSchema } from '@hachimi/protocol'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import { getAppSetting, saveAppSetting } from '../db/apps.ts'
import { vaultState } from '../db/broker.ts'
import { composioBrokerTransport } from '../security/composio-broker-transport.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { OutboundWsStatusError } from '../security/outbound-ws.ts'
import type { OutboundWs } from '../security/outbound-ws.ts'
import { VaultError } from '../security/vault-store.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { connectorCredentials, connectorCredentialSchema } from './connector-credentials.ts'
import {
  createPreReadyBuffer, decodeWsText, mapOutboundWsError,
  type VoiceAdapterEvent, type VoiceUpstreamAdapter,
} from './voice-upstream.ts'

const settingKey = 'voice_broker_installation_v1'
const stopWaitTimeoutMs = 5_000

const installationResponseSchema = z.object({
  installationId: z.string().min(1).max(128),
  token: z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/u),
})

const storedInstallationSchema = z.strictObject({
  installationId: z.string().min(1).max(128),
  issuer: z.string(),
  epoch: z.number().int().nonnegative(),
  credential: connectorCredentialSchema,
})

type StoredInstallation = z.infer<typeof storedInstallationSchema>

export function createVoiceBrokerClient(options: {
  db: ReturnType<typeof openDatabase>
  vault: VaultStore
  outbound: OutboundHttp
  outboundWs: OutboundWs
  brokerUrl: string
  registrationToken?: string
}) {
  const transport = composioBrokerTransport(options.brokerUrl, options.outbound)
  const issuer = transport.issuer
  const wsOrigin = issuer.replace(/^https:/u, 'wss:').replace(/^http:/u, 'ws:')
  const allowLoopbackHttp = issuer.startsWith('http://')
  const credentials = connectorCredentials(options.vault)

  let stored = storedInstallationSchema.optional().safeParse(getAppSetting(options.db, settingKey)).data
  let registration: Promise<StoredInstallation> | undefined

  function current() {
    if (stored?.issuer === issuer && stored.epoch === vaultState(options.db).epoch) return stored
  }

  function forget(entry: StoredInstallation) {
    if (current() !== entry) return
    saveAppSetting(options.db, settingKey, undefined)
    stored = undefined
    if (options.vault.status().status === 'ready') credentials.remove(entry.credential)
  }

  function readToken(entry: StoredInstallation) {
    if (current() !== entry) throw new Error('voice_broker_installation_changed')
    return credentials.use(entry.credential, entry.installationId, entry.issuer, (token) => token)
  }

  async function register(): Promise<StoredInstallation> {
    const epoch = vaultState(options.db).epoch
    const prior = stored
    const response = await transport.send('/v1/installations', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        ...(options.registrationToken ? { 'x-broker-registration-token': options.registrationToken } : {}),
      },
    })
    if (response.status < 200 || response.status >= 300) throw new Error('voice_broker_register_failed')
    const { installationId, token } = installationResponseSchema.parse(JSON.parse(response.body.toString('utf8')))
    if (vaultState(options.db).epoch !== epoch) throw new Error('voice_broker_installation_changed')
    const credential = credentials.write(installationId, issuer, token)
    const next: StoredInstallation = { installationId, issuer, epoch, credential }
    try {
      saveAppSetting(options.db, settingKey, next)
    } catch (error) {
      credentials.remove(credential)
      throw error
    }
    stored = next
    if (prior) credentials.remove(prior.credential)
    return next
  }

  function existing(): StoredInstallation | undefined {
    const entry = current()
    if (!entry) return
    try {
      readToken(entry)
      return entry
    } catch (error) {
      if (!(error instanceof VaultError) || error.code !== 'vault_binding_mismatch') throw error
      forget(entry)
    }
  }

  async function ensure(): Promise<StoredInstallation> {
    options.vault.assertReady()
    const entry = existing()
    if (entry) return entry
    registration ??= register().finally(() => {
      registration = undefined
    })
    return registration
  }

  function openStream(streamOptions: {
    sampleRate: 24000 | 16000
    onEvent: (event: VoiceAdapterEvent) => void
  }): VoiceUpstreamAdapter {
    const preReadyBuffer = createPreReadyBuffer(streamOptions.sampleRate * 2 * 3)
    const connectAbort = new AbortController()
    let ws: WebSocket | null = null
    let upstreamReady = false
    let stopRequested = false
    let stopSent = false
    let closed = false
    let stopTimer: ReturnType<typeof setTimeout> | undefined

    function clearStopTimer() {
      if (stopTimer) {
        clearTimeout(stopTimer)
        stopTimer = undefined
      }
    }

    function finish(event?: VoiceAdapterEvent) {
      if (closed) return
      closed = true
      clearStopTimer()
      preReadyBuffer.clear()
      connectAbort.abort()
      const socket = ws
      ws = null
      if (socket) {
        socket.removeAllListeners()
        if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
          socket.close(1000)
        }
      }
      if (event) streamOptions.onEvent(event)
    }

    function sendStopFrame() {
      if (stopSent || closed || !ws || ws.readyState !== ws.OPEN) return
      stopSent = true
      ws.send(JSON.stringify({ type: 'stop' }))
      stopTimer = setTimeout(() => finish({ type: 'done' }), stopWaitTimeoutMs).unref()
    }

    async function connectOnce(): Promise<{ ws: WebSocket; entry: StoredInstallation }> {
      const entry = await ensure()
      const token = readToken(entry)
      try {
        const socket = await options.outboundWs(`${wsOrigin}/v1/voice/stream`, {
          headers: { authorization: `Bearer ${token}` },
          allowLoopbackHttp,
          signal: connectAbort.signal,
        })
        return { ws: socket, entry }
      } catch (error) {
        if (error instanceof OutboundWsStatusError && error.statusCode === 401) {
          forget(entry)
          const fresh = await ensure()
          const freshToken = readToken(fresh)
          const socket = await options.outboundWs(`${wsOrigin}/v1/voice/stream`, {
            headers: { authorization: `Bearer ${freshToken}` },
            allowLoopbackHttp,
            signal: connectAbort.signal,
          })
          return { ws: socket, entry: fresh }
        }
        throw error
      }
    }

    void connectOnce().then(({ ws: socket }) => {
      if (closed) {
        socket.close(1000)
        return
      }
      ws = socket
      socket.on('message', (data, isBinary) => {
        if (isBinary || closed) return
        const text = decodeWsText(data)
        if (!text) return
        let json: unknown
        try {
          json = JSON.parse(text)
        } catch {
          return
        }
        const parsed = voiceServerFrameSchema.safeParse(json)
        if (!parsed.success) return
        const frame = parsed.data
        if (frame.type === 'ready') return
        if (frame.type === 'done' || frame.type === 'error') {
          finish(frame)
          return
        }
        streamOptions.onEvent(frame)
      })
      socket.on('error', () => finish({ type: 'error', code: 'network' }))
      socket.once('close', () => {
        if (!closed) finish({ type: 'error', code: 'network' })
      })

      socket.send(JSON.stringify({ type: 'start', sampleRate: streamOptions.sampleRate }))
      upstreamReady = true
      preReadyBuffer.flush((chunk) => {
        if (!closed && ws && ws.readyState === ws.OPEN) ws.send(chunk, { binary: true })
      })
      if (stopRequested) sendStopFrame()
    }, (error: unknown) => {
      if (closed) return
      if (error instanceof VaultError) finish({ type: 'error', code: 'unavailable' })
      else finish({ type: 'error', code: mapOutboundWsError(error) })
    })

    return {
      sendAudio(chunk: Buffer) {
        if (closed || stopRequested) return
        if (!upstreamReady) {
          preReadyBuffer.push(chunk)
          return
        }
        if (ws && ws.readyState === ws.OPEN) ws.send(chunk, { binary: true })
      },
      stop() {
        if (closed || stopRequested) return
        stopRequested = true
        if (upstreamReady) sendStopFrame()
      },
      close() {
        if (ws && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'cancel' }))
        }
        finish()
      },
    }
  }

  return { issuer, ensure, openStream }
}
