import { expect, it } from 'vitest'
import { AcpSemaphore } from '../src/services/acp-semaphore.ts'
import { createAuth } from '../src/services/auth.ts'
import { SessionInbox } from '../src/services/session-inbox.ts'

it('serves live tasks before deferred tasks when a session becomes idle', async () => {
  const inbox = new SessionInbox()
  const blocker = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const order: string[] = []
  const first = inbox.enqueue('deferred', async () => { entered.resolve(); await blocker.promise })
  await entered.promise
  const deferred = inbox.enqueue('deferred', async () => { order.push('deferred') })
  const live = inbox.enqueue('live', async () => { order.push('live') })
  blocker.resolve()
  await Promise.all([first, deferred, live, inbox.idle()])
  expect(order).toEqual(['live', 'deferred'])
})

it('removes an aborted semaphore waiter and hands the permit to the next live operation', async () => {
  const semaphore = new AcpSemaphore()
  const controller = new AbortController()
  const blocked = Promise.withResolvers<string>()
  const entered = Promise.withResolvers<void>()
  const first = semaphore.run(new AbortController().signal, () => { entered.resolve(); return blocked.promise })
  await entered.promise
  const cancelled = semaphore.run(controller.signal, async () => { throw new Error('不应执行') })
  const next = semaphore.run(new AbortController().signal, async () => 'next')
  controller.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  blocked.resolve('first')
  await expect(Promise.all([first, next])).resolves.toEqual(['first', 'next'])
})

it('expires tickets at the exact deadline and consumes each ticket once', () => {
  const auth = createAuth('test-token')
  const first = auth.issueTicket(100)
  const second = auth.issueTicket(100)
  expect(auth.consumeTicket(first.ticket, first.expiresAtMs)).toBe(false)
  expect(auth.consumeTicket(second.ticket, second.expiresAtMs - 1)).toBe(true)
  expect(auth.consumeTicket(second.ticket, second.expiresAtMs - 1)).toBe(false)
  expect(auth.authenticate('Bearer test-token')).toEqual({ kind: 'legacy', id: 'legacy', role: 'owner' })
  expect(auth.authenticate('Bearer invalid-token')).toBeNull()
  expect(auth.isAuthorized('Bearer test-token')).toBe(true)
  expect(auth.isAuthorized('Bearer invalid-token')).toBe(false)
})
