import { randomBytes, randomUUID } from 'node:crypto'
import { encodePairingBundle, pairingOriginSchema } from '@hachimi/protocol'
import type { pairingCreateRequestSchema, pairingRedeemRequestSchema } from '@hachimi/protocol'
import type { z } from 'zod'
import type { openDatabase } from '../db/database.ts'
import { insertPairingCode, listActiveDevices, purgeExpiredPairingCodes, redeemPairingCode, revokeDevice } from '../db/pairing.ts'
import { credentialDigest } from './auth.ts'
import type { AuthPrincipal } from './auth.ts'
import { WorkbenchError } from './workbench-error.ts'

const codeLifetimeMs = 300_000
const minuteMs = 60_000

function originOf(value: string | undefined) {
  const url = value && URL.parse(value)
  if (url && (url.protocol === 'https:' || url.protocol === 'http:')) return url.origin
}

export function createPairingService(
  db: ReturnType<typeof openDatabase>,
  options: { localMode?: boolean; publicOrigin?: string; oauthRedirectUri?: string },
  onRevoke: (principalId: string) => void | Promise<void>,
  now = Date.now,
) {
  const origins = [originOf(options.publicOrigin), originOf(options.oauthRedirectUri)].filter((origin) => origin !== undefined)
  const attempts: { ip: string; time: number }[] = []

  return {
    localMode: options.localMode === true,
    originAllowed(origin: string, requestOrigin: string | undefined) {
      if (origin === 'null') return false
      if (origin === requestOrigin || origins.includes(origin)) return true
      if (['tauri://localhost', 'http://tauri.localhost', 'capacitor://localhost'].includes(origin)) return true
      const url = URL.parse(origin)
      return Boolean(url?.origin === origin && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
    },
    limit(ip: string) {
      const time = now()
      while (attempts[0] && attempts[0].time <= time - minuteMs) attempts.shift()
      const sameIp = attempts.filter((attempt) => attempt.ip === ip)
      const earliest = sameIp.length >= 5 ? sameIp[0] : attempts.length >= 60 ? attempts[0] : undefined
      if (earliest) return Math.ceil((earliest.time + minuteMs - time) / 1000)
      attempts.push({ ip, time })
    },
    create(request: z.infer<typeof pairingCreateRequestSchema>, createOptions: { requestOrigin?: string; source: 'owner-device' | 'ops' }) {
      const ownerDevice = createOptions.source === 'owner-device'
      if (ownerDevice && (request.ttlSeconds !== undefined || request.maxUses !== undefined)) {
        throw new WorkbenchError(400, 'pairing_options_forbidden')
      }
      const role = ownerDevice && !options.localMode ? 'device' : request.role ?? 'device'
      if (!ownerDevice && (request.ttlSeconds !== undefined || (request.maxUses !== undefined && request.maxUses > 1)) && role !== 'device') {
        throw new WorkbenchError(400, 'extended_pairing_owner_forbidden')
      }
      const url = pairingOriginSchema.safeParse(request.url ?? origins.find((origin) => pairingOriginSchema.safeParse(origin).success) ?? createOptions.requestOrigin)
      if (!url.success || (ownerDevice && !options.localMode && (
        !origins.includes(url.data) && !(url.data === createOptions.requestOrigin && url.data.startsWith('https://'))
      ))) throw new WorkbenchError(400, 'invalid_pairing_origin')
      const label = request.label ?? 'Hachimi'
      const code = randomBytes(32).toString('base64url')
      let pairing: string
      try {
        pairing = encodePairingBundle({ v: 1, url: url.data, label, code })
      } catch {
        throw new WorkbenchError(400, 'invalid_pairing_bundle')
      }
      const createdAt = now()
      const ttlMs = !ownerDevice && request.ttlSeconds !== undefined ? request.ttlSeconds * 1000 : codeLifetimeMs
      const maxUses = !ownerDevice && request.maxUses !== undefined ? request.maxUses : 1
      const expiresAtMs = createdAt + ttlMs
      purgeExpiredPairingCodes(db, createdAt)
      insertPairingCode(db, credentialDigest(code), label, role, createdAt, expiresAtMs, maxUses)
      return { pairing, code, url: url.data, label, role, expiresAtMs }
    },
    redeem(request: z.infer<typeof pairingRedeemRequestSchema>) {
      const bearerToken = 'hch_dev_' + randomBytes(32).toString('base64url')
      const deviceId = randomUUID()
      const role = redeemPairingCode(db, credentialDigest(request.code), {
        id: deviceId, hash: credentialDigest(bearerToken), name: request.deviceName,
      }, now())
      return role && { deviceId, bearerToken, role }
    },
    list(principal: AuthPrincipal) {
      return { devices: listActiveDevices(db, principal.id, principal.role === 'owner') }
    },
    async revoke(principal: AuthPrincipal, id: string) {
      if (principal.role !== 'owner' && principal.id !== id) throw new WorkbenchError(403, 'forbidden')
      if (revokeDevice(db, id, now())) await onRevoke(id)
    },
  }
}
