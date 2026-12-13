import { z } from 'zod'
import { getAppSetting, saveAppSetting } from '../db/apps.ts'
import { vaultState } from '../db/broker.ts'
import type { openDatabase } from '../db/database.ts'
import { composioBrokerTransport } from '../security/composio-broker-transport.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { VaultError } from '../security/vault-store.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { connectorCredentials, connectorCredentialSchema } from '../services/connector-credentials.ts'
import { validatePushRelayUrl } from './apns-config.ts'
import type { ApnsClient, ApnsResult } from './apns.ts'
import { pushPayload } from './payload.ts'
import type { PushNotification } from './payload.ts'

const settingKey = 'push_relay_installation_v1'
const registrationTimeoutMs = 5_000
const maxRelayResponseBytes = 4096
const deviceTokenPattern = /^(?:[a-fA-F0-9]{2}){16,256}$/u
const relayDeadTokenReasons = new Set([
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
  'ExpiredToken',
  'Unregistered',
])

const installationResponseSchema = z.object({
  installationId: z.string().min(1).max(128),
  token: z.string().min(8).max(512).regex(/^[\x21-\x7e]+$/u),
})

const upstreamResultSchema = z.strictObject({
  status: z.number().int().min(200).max(599),
  reason: z.string().regex(/^[A-Za-z]{0,64}$/u),
})

const storedInstallationSchema = z.strictObject({
  installationId: z.string().min(1).max(128),
  issuer: z.string(),
  epoch: z.number().int().nonnegative(),
  credential: connectorCredentialSchema,
})

type StoredInstallation = z.infer<typeof storedInstallationSchema>

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function isValidDeadTokenPair(status: number, reason: string): boolean {
  if (status === 410) return reason === 'Unregistered' || reason === 'ExpiredToken'
  if (status === 400) return reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic'
  return false
}

function classifyRelayResponse(
  status: number,
  headers: Record<string, string | string[] | undefined>,
  body: Buffer,
): ApnsResult {
  const upstreamHeader = headers['x-push-relay-upstream']
  const contentTypeHeader = headers['content-type']
  const upstreamValue = Array.isArray(upstreamHeader) ? upstreamHeader[0] : upstreamHeader
  const contentType = String(Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader ?? '').toLowerCase()
  const isUpstream = upstreamValue === 'apns'
  const isJson = contentType === 'application/json' || contentType.startsWith('application/json;')

  if (isUpstream && isJson) {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(body.toString('utf8'))
    } catch {
      return { status: 502, reason: '' }
    }
    const parsed = upstreamResultSchema.safeParse(parsedJson)
    if (!parsed.success || parsed.data.status !== status) {
      return { status: 502, reason: '' }
    }
    const { reason } = parsed.data
    if (status === 200) return { status: 200, reason: '' }
    if (status === 413) {
      return reason === 'PayloadTooLarge' ? { status: 413, reason: 'PayloadTooLarge' } : { status: 502, reason: '' }
    }
    if (status === 410 || relayDeadTokenReasons.has(reason)) {
      return isValidDeadTokenPair(status, reason) ? { status, reason } : { status: 502, reason: '' }
    }
    return { status, reason }
  }

  if (status === 403 || status === 401) {
    return { status: 503, reason: '' }
  }
  if (status === 200 || status === 410 || status === 413 || status < 200 || status > 599) {
    return { status: 502, reason: '' }
  }
  return { status, reason: '' }
}

export function createPushRelayClient(options: {
  db: ReturnType<typeof openDatabase>
  vault: VaultStore
  outbound: OutboundHttp
  relayUrl: string
  registrationToken?: string
}): ApnsClient {
  const validatedUrl = validatePushRelayUrl(options.relayUrl)
  const transport = composioBrokerTransport(validatedUrl, options.outbound)
  const issuer = transport.issuer
  const credentials = connectorCredentials(options.vault)
  const closeController = new AbortController()

  let stored = storedInstallationSchema.optional().safeParse(getAppSetting(options.db, settingKey)).data
  let registration: Promise<StoredInstallation> | undefined

  function current(): StoredInstallation | undefined {
    if (stored?.issuer === issuer && stored.epoch === vaultState(options.db).epoch) {
      return stored
    }
  }

  function forget(entry: StoredInstallation): void {
    if (current() !== entry) return
    saveAppSetting(options.db, settingKey, undefined)
    stored = undefined
    if (options.vault.status().status === 'ready') {
      credentials.remove(entry.credential)
    }
  }

  function readToken(entry: StoredInstallation): string {
    if (current() !== entry) throw new Error('push_relay_installation_changed')
    return credentials.use(entry.credential, entry.installationId, entry.issuer, (token) => token)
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

  async function register(): Promise<StoredInstallation> {
    const epoch = vaultState(options.db).epoch
    const prior = stored
    const registerSignal = AbortSignal.any([AbortSignal.timeout(registrationTimeoutMs), closeController.signal])
    const response = await transport.send('/v1/installations', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        ...(options.registrationToken ? { 'x-broker-registration-token': options.registrationToken } : {}),
      },
      maxResponseBytes: maxRelayResponseBytes,
      totalTimeoutMs: registrationTimeoutMs,
      signal: registerSignal,
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error('push_relay_register_failed')
    }
    const { installationId, token } = installationResponseSchema.parse(JSON.parse(response.body.toString('utf8')))
    if (vaultState(options.db).epoch !== epoch) {
      throw new Error('push_relay_installation_changed')
    }
    options.vault.assertReady()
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

  async function ensure(callerSignal: AbortSignal): Promise<StoredInstallation> {
    callerSignal.throwIfAborted()
    options.vault.assertReady()
    const entry = existing()
    if (entry) return entry
    registration ??= register().finally(() => {
      registration = undefined
    })
    return raceSignal(registration, callerSignal)
  }

  async function send(
    token: string,
    notification: PushNotification,
    signal: AbortSignal,
    canSend?: () => boolean,
  ): Promise<ApnsResult> {
    const combinedSignal = AbortSignal.any([signal, closeController.signal])
    combinedSignal.throwIfAborted()

    if (!deviceTokenPattern.test(token)) {
      return { status: 400, reason: 'BadDeviceToken' }
    }

    const payloadJson = pushPayload(notification)
    if (!payloadJson) return { status: 413, reason: 'PayloadTooLarge' }

    const fence = () => {
      if (canSend && !canSend()) throw new Error('ambient_inactive')
    }

    fence()

    const body = JSON.stringify({
      deviceToken: token,
      apnsId: notification.id,
      ...(notification.expiresAtMs !== undefined && {
        expiration: Math.max(0, Math.floor(notification.expiresAtMs / 1000)),
      }),
      payload: JSON.parse(payloadJson) as unknown,
    })

    const sendOnce = (entry: StoredInstallation) => transport.send('/v1/push', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body,
      maxResponseBytes: maxRelayResponseBytes,
      signal: combinedSignal,
      beforeSend: () => {
        fence()
        return { authorization: `Bearer ${readToken(entry)}` }
      },
    })

    const entry = await ensure(combinedSignal)
    let response = await sendOnce(entry)
    if (response.status === 401 && response.headers['x-push-relay-upstream'] !== 'apns') {
      forget(entry)
      const freshEntry = await ensure(combinedSignal)
      response = await sendOnce(freshEntry)
    }

    return classifyRelayResponse(response.status, response.headers, response.body)
  }

  return {
    send,
    close() {
      closeController.abort('shutdown')
    },
  }
}
