import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { WsTicket } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { findActiveDevice, isDeviceActive, touchDevice } from '../db/pairing.ts'

export type AuthPrincipal =
  | { kind: 'legacy'; id: 'legacy'; role: 'owner' }
  | { kind: 'device'; id: string; role: 'owner' | 'device'; name: string }

const legacy: AuthPrincipal = { kind: 'legacy', id: 'legacy', role: 'owner' }
const ticketLifetimeMs = 15000

export function credentialDigest(value: string) {
  return createHash('sha256').update(value).digest()
}

export function createAuth(authToken: string, db?: ReturnType<typeof openDatabase>) {
  if (!authToken || /\s/u.test(authToken)) throw new Error('HACHIMI_AUTH_TOKEN 无效')
  const bearer = credentialDigest(authToken)
  const tickets = new Map<string, { expiresAtMs: number; principal: AuthPrincipal }>()
  const connections = new Map<string, Set<() => void>>()

  function active(id: string) {
    return id === legacy.id || Boolean(db && isDeviceActive(db, id))
  }

  function consumePrincipalTicket(ticket: string, now = Date.now()) {
    const key = credentialDigest(ticket).toString('hex')
    const grant = tickets.get(key)
    tickets.delete(key)
    if (grant && grant.expiresAtMs > now && active(grant.principal.id)) return grant.principal
    return null
  }

  function authenticate(authorization: string | undefined): AuthPrincipal | null {
    const token = /^Bearer (\S+)$/iu.exec(authorization ?? '')?.[1]
    if (!token) return null
    const digest = credentialDigest(token)
    if (timingSafeEqual(digest, bearer)) return legacy
    if (!db || !/^hch_dev_[\w-]{43}$/u.test(token)) return null
    const device = findActiveDevice(db, digest)
    if (!device) return null
    touchDevice(db, device.id, Date.now())
    return { kind: 'device', ...device }
  }

  return {
    active,
    authenticate,
    isAuthorized(authorization: string | undefined) {
      return Boolean(authenticate(authorization))
    },
    issueTicket(now = Date.now(), principal: AuthPrincipal = legacy): WsTicket {
      for (const [key, grant] of tickets) {
        if (grant.expiresAtMs > now) break
        tickets.delete(key)
      }
      const ticket = randomBytes(32).toString('base64url')
      const expiresAtMs = now + ticketLifetimeMs
      tickets.set(credentialDigest(ticket).toString('hex'), { expiresAtMs, principal })
      return { ticket, expiresAtMs }
    },
    consumePrincipalTicket,
    consumeTicket(ticket: string, now = Date.now()) {
      return Boolean(consumePrincipalTicket(ticket, now))
    },
    track(principalId: string, disconnect: () => void) {
      if (!active(principalId)) {
        disconnect()
        return () => undefined
      }
      const tracked = connections.get(principalId) ?? new Set()
      tracked.add(disconnect)
      connections.set(principalId, tracked)
      return () => {
        tracked.delete(disconnect)
        if (!tracked.size && connections.get(principalId) === tracked) connections.delete(principalId)
      }
    },
    disconnect(principalId: string) {
      for (const [key, grant] of tickets) if (grant.principal.id === principalId) tickets.delete(key)
      const tracked = connections.get(principalId)
      connections.delete(principalId)
      for (const close of tracked ?? []) close()
    },
  }
}

export type GatewayAuth = ReturnType<typeof createAuth>
