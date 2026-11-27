import { createHash, randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import type { DesktopMode } from '@hachimi/protocol'

type DeviceLease = { deviceId: string; principalId: string; expiresAt: number; disconnect?: () => void }
type Ticket = { mode: DesktopMode; principalId: string; expiresAtMs: number; lease?: DeviceLease }

const lifetimeMs = 60_000

function digest(ticket: string) {
  return createHash('sha256').update(ticket).digest('hex')
}

export function desktopTarget(value: string) {
  const port = /^127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(value)?.[1]
  if (!port || Number(port) > 65535) throw new Error('VNC 目标必须为 127.0.0.1:<port>')
  return { host: '127.0.0.1', port: Number(port) }
}

export function createDesktopLease(target: ReturnType<typeof desktopTarget>, now = Date.now) {
  const tickets = new Map<string, Ticket>()
  const waiters = new Set<() => void>()
  let device: DeviceLease | undefined
  let agent: symbol | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined

  function notify() {
    for (const wake of waiters) wake()
  }

  function clearDevice() {
    const disconnect = device?.disconnect
    device = undefined
    clearTimeout(expiry)
    disconnect?.()
    notify()
  }

  function expire() {
    if (device && !device.disconnect && device.expiresAt <= now()) clearDevice()
  }

  function protect(lease: DeviceLease) {
    lease.expiresAt = now() + lifetimeMs
    clearTimeout(expiry)
    expiry = setTimeout(expire, lifetimeMs).unref()
  }

  function acquireAgent(turnId: string) {
    expire()
    if (device) return { status: 'manual' } as const
    if (agent) return { status: 'busy' } as const
    const owner = Symbol(turnId)
    agent = owner
    return {
      status: 'acquired',
      release() {
        if (agent !== owner) return
        agent = undefined
        notify()
      },
    } as const
  }

  return {
    target,
    issue(deviceId: string, mode: DesktopMode, principalId = 'legacy') {
      expire()
      const issuedAt = now()
      for (const [key, value] of tickets) {
        if (value.expiresAtMs > issuedAt) break
        tickets.delete(key)
      }
      if (mode === 'takeover' && (agent || (device && (device.deviceId !== deviceId || device.principalId !== principalId)))) return
      const ticket = randomBytes(32).toString('base64url')
      const expiresAtMs = issuedAt + lifetimeMs
      let lease: DeviceLease | undefined
      if (mode === 'takeover') {
        device ??= { deviceId, principalId, expiresAt: expiresAtMs }
        lease = device
        if (!lease.disconnect) protect(lease)
      }
      tickets.set(digest(ticket), { mode, expiresAtMs, lease, principalId })
      return { ticket, expiresAtMs }
    },
    consume(ticket: string) {
      expire()
      const key = digest(ticket)
      const value = tickets.get(key)
      tickets.delete(key)
      if (!value || value.expiresAtMs <= now()) return
      if (value.mode === 'view') return { mode: value.mode, principalId: value.principalId }
      const lease = value.lease
      if (!lease || lease !== device || lease.disconnect) return
      return {
        mode: value.mode, principalId: value.principalId,
        connect(disconnect: () => void) {
          if (device !== lease || lease.disconnect) return
          clearTimeout(expiry)
          lease.disconnect = disconnect
          return () => {
            if (device === lease && lease.disconnect === disconnect) {
              lease.disconnect = undefined
              protect(lease)
            }
          }
        },
      }
    },
    revoke(principalId: string) {
      for (const [key, ticket] of tickets) if (ticket.principalId === principalId) tickets.delete(key)
      if (device?.principalId === principalId) clearDevice()
    },
    release(deviceId: string, principalId = 'legacy') {
      expire()
      if (!device) return true
      if (device.deviceId !== deviceId || device.principalId !== principalId) return false
      clearDevice()
      return true
    },
    acquireAgent,
    async runAgent<Result>(signal: AbortSignal, work: () => Promise<Result>) {
      for (;;) {
        signal.throwIfAborted()
        const lease = acquireAgent('legacy')
        if (lease.status === 'acquired') {
          try { return await work() }
          finally { lease.release() }
        }
        const waiter = Promise.withResolvers<void>()
        const abort = addAbortListener(signal, () => waiter.reject(signal.reason))
        waiters.add(waiter.resolve)
        try {
          await waiter.promise
        } finally {
          waiters.delete(waiter.resolve)
          abort[Symbol.dispose]()
        }
      }
    },
  }
}

export type DesktopLease = ReturnType<typeof createDesktopLease>
