import { base64ToBytes, bytesToBase64Url } from './json.ts'

const refreshTtlMs = 45 * 60_000
const stormCooldownMs = 60_000
const maxCacheEntries = 8

type CachedSignerState = {
  keyPromise: Promise<CryptoKey | null>
  tokenEntry?: { token: string; issuedAtMs: number }
  inFlight?: Promise<string>
  cooldownSetAtMs: number
  cooldownUntilMs: number
}

const isolateSignerCache = new Map<string, CachedSignerState>()

function extractPkcs8Der(privateKey: string): Uint8Array | null {
  const normalized = privateKey
    .replace(/\\n/gu, '\n')
    .replace(/^-{5}[^-]+-{5}$/gmu, '')
    .replace(/\s+/gu, '')
  if (!normalized || !/^[A-Za-z0-9+/]+={0,2}$/u.test(normalized) || normalized.length % 4 !== 0) {
    return null
  }
  try {
    return base64ToBytes(normalized)
  } catch {
    return null
  }
}

async function importApnsKey(privateKey: string): Promise<CryptoKey | null> {
  const der = extractPkcs8Der(privateKey)
  if (!der || der.byteLength === 0) return null
  try {
    return await crypto.subtle.importKey(
      'pkcs8',
      der as BufferSource,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    )
  } catch {
    return null
  }
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function fingerprintConfig(teamId: string, keyId: string, privateKey: string): Promise<string> {
  const encoded = new TextEncoder().encode(`${teamId}\u0000${keyId}\u0000${privateKey}`)
  const digest = await crypto.subtle.digest('SHA-256', encoded)
  return hex(new Uint8Array(digest))
}

function encodeJwtPart(value: object): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)))
}

export type ApnsJwtSigner = {
  isKeyValid(): Promise<boolean>
  getToken(nowMs: number): Promise<string>
  invalidate(token: string): void
  canRefreshAfter403(nowMs: number, reason: string): boolean
  recordStormCooldown(nowMs: number): void
}

export function createApnsJwtSigner(config: {
  teamId: string
  keyId: string
  privateKey: string
}): ApnsJwtSigner {
  let resolvedState: CachedSignerState | undefined
  let statePromise: Promise<CachedSignerState> | undefined

  function getState(): Promise<CachedSignerState> {
    if (statePromise) return statePromise
    statePromise = (async () => {
      const fingerprint = await fingerprintConfig(config.teamId, config.keyId, config.privateKey)
      const existing = isolateSignerCache.get(fingerprint)
      if (existing) {
        resolvedState = existing
        return existing
      }
      if (isolateSignerCache.size >= maxCacheEntries) {
        isolateSignerCache.clear()
      }
      const created: CachedSignerState = {
        keyPromise: importApnsKey(config.privateKey),
        cooldownSetAtMs: 0,
        cooldownUntilMs: 0,
      }
      isolateSignerCache.set(fingerprint, created)
      resolvedState = created
      return created
    })()
    return statePromise
  }

  async function signFresh(state: CachedSignerState, nowMs: number): Promise<string> {
    const key = await state.keyPromise
    if (!key) throw new Error('apns_key_invalid')
    const header = encodeJwtPart({ alg: 'ES256', kid: config.keyId })
    const claims = encodeJwtPart({ iss: config.teamId, iat: Math.floor(nowMs / 1000) })
    const input = `${header}.${claims}`
    const signatureBuffer = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      new TextEncoder().encode(input),
    )
    const token = `${input}.${bytesToBase64Url(new Uint8Array(signatureBuffer))}`
    state.tokenEntry = { token, issuedAtMs: nowMs }
    return token
  }

  return {
    async isKeyValid() {
      const state = await getState()
      const key = await state.keyPromise
      return key !== null
    },

    async getToken(nowMs: number) {
      const state = await getState()
      const cached = state.tokenEntry
      if (cached && nowMs >= cached.issuedAtMs && nowMs - cached.issuedAtMs < refreshTtlMs) {
        return cached.token
      }
      if (!state.inFlight) {
        state.inFlight = signFresh(state, nowMs).finally(() => {
          state.inFlight = undefined
        })
      }
      return state.inFlight
    },

    invalidate(token: string) {
      if (resolvedState?.tokenEntry?.token === token) {
        resolvedState.tokenEntry = undefined
      }
    },

    canRefreshAfter403(nowMs: number, reason: string) {
      if (!resolvedState) return true
      if (reason === 'TooManyProviderTokenUpdates') {
        resolvedState.cooldownSetAtMs = nowMs
        resolvedState.cooldownUntilMs = nowMs + stormCooldownMs
        return false
      }
      if (nowMs >= resolvedState.cooldownSetAtMs && nowMs < resolvedState.cooldownUntilMs) {
        return false
      }
      return true
    },

    recordStormCooldown(nowMs: number) {
      if (resolvedState) {
        resolvedState.cooldownSetAtMs = nowMs
        resolvedState.cooldownUntilMs = nowMs + stormCooldownMs
      }
    },
  }
}
