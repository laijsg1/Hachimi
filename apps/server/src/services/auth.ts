import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { WsTicket } from '@hachimi/protocol'

const ticketLifetimeMs = 15000

function digest(value: string) {
  return createHash('sha256').update(value).digest()
}

export function createAuth(authToken: string) {
  if (!authToken || /\s/u.test(authToken)) throw new Error('HACHIMI_AUTH_TOKEN 无效')
  const bearer = digest(authToken)
  const tickets = new Map<string, number>()
  return {
    authenticate(authorization: string | undefined) {
      const match = /^Bearer (\S+)$/iu.exec(authorization ?? '')
      return match?.[1] !== undefined && timingSafeEqual(digest(match[1]), bearer)
    },
    issueTicket(now = Date.now()): WsTicket {
      for (const [key, expiresAtMs] of tickets) {
        if (expiresAtMs > now) break
        tickets.delete(key)
      }
      const ticket = randomBytes(32).toString('base64url')
      const expiresAtMs = now + ticketLifetimeMs
      tickets.set(digest(ticket).toString('hex'), expiresAtMs)
      return { ticket, expiresAtMs }
    },
    consumeTicket(ticket: string, now = Date.now()) {
      const key = digest(ticket).toString('hex')
      const expiresAtMs = tickets.get(key)
      tickets.delete(key)
      return expiresAtMs !== undefined && expiresAtMs > now
    },
  }
}
