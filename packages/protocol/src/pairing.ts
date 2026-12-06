import { z } from 'zod'

const prefix = 'hachimi-pair-v1:'
const bundleLimit = 2048
const role = z.enum(['owner', 'device'])
const label = z.string()
const code = z.string()

function localHostname(hostname: string) {
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') return true
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)) return false
  const [first, second = 0] = hostname.split('.').map(Number)
  return first === 10 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168) || (first === 169 && second === 254)
}

export const pairingOriginSchema = z.string().max(bundleLimit).refine((value) => {
  try {
    const url = new URL(value)
    return url.origin === value
      && (url.protocol === 'https:' || (url.protocol === 'http:' && localHostname(url.hostname)))
  } catch {
    return false
  }
})

export const pairingBundleSchema = z.strictObject({ v: z.literal(1), url: pairingOriginSchema, code, label })
export type PairingBundle = z.infer<typeof pairingBundleSchema>

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

export function encodePairingBundle(bundle: PairingBundle) {
  const bytes = new TextEncoder().encode(JSON.stringify(pairingBundleSchema.parse(bundle)))
  if (Math.ceil(bytes.length * 4 / 3) + prefix.length > bundleLimit) throw new Error('Pairing bundle too long')
  return prefix + base64url(bytes)
}

export function decodePairingBundle(encoded: string): PairingBundle {
  const payload = encoded.slice(prefix.length)
  if (encoded.length > bundleLimit || !encoded.startsWith(prefix) || !/^[A-Za-z0-9_-]+$/u.test(payload)) {
    throw new Error('Invalid pairing bundle')
  }
  const bytes = Uint8Array.from(atob(payload.replaceAll('-', '+').replaceAll('_', '/')), (byte) => byte.charCodeAt(0))
  if (base64url(bytes) !== payload) throw new Error('Invalid pairing bundle')
  return pairingBundleSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)))
}

export const pairingCreateRequestSchema = z.strictObject({
  label: label.optional(),
  role: role.optional(),
  url: pairingOriginSchema.optional(),
  ttlSeconds: z.int().min(60).max(30 * 24 * 3600).optional(),
  maxUses: z.int().min(1).max(20).optional(),
})
export const pairingCreateResponseSchema = z.strictObject({
  pairing: z.string().max(bundleLimit), code, url: pairingOriginSchema, label, role, expiresAtMs: z.int(),
})
export const pairingRedeemRequestSchema = z.strictObject({ code, deviceName: label })
export const pairingRedeemResponseSchema = z.strictObject({ deviceId: z.string(), bearerToken: z.string(), role })
export const deviceInfoSchema = z.strictObject({
  id: z.string(), name: label, role, createdAtMs: z.int(), lastSeenAtMs: z.int(), current: z.boolean(),
})
export const deviceListResponseSchema = z.strictObject({ devices: z.array(deviceInfoSchema) })
