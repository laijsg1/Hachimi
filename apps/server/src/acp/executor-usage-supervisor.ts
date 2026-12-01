import type { Socket } from 'node:net'
import { finished } from 'node:stream/promises'
import type { Readable, Transform, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { generationStorage } from '../db/agy-usage-counts.ts'
import type { GenerationWindow } from '../db/agy-usage-counts.ts'
import { usageIdentifier } from '../model-usage-values.ts'
import {
  decodeExecutorAcp, encodeExecutorAcp, gatewayFrame, sendExecutorFrame,
} from './executor-usage-wire.ts'
import { routerWire } from './scoped-router.ts'
import { isRecord } from './session-updates.ts'

type Child = { stdin: Writable; stdout: Readable; closed: Promise<unknown>; stop(): Promise<void> }
type RequestId = string | number
type Sampling = { attemptId: string; sessionId: string; collect(): GenerationWindow }

function requestId(value: unknown): RequestId | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'string' && value.length <= 128) return value
}

export async function serveExecutorUsage(socket: Socket, child: Child, guard: Transform, storage: ReturnType<typeof generationStorage>, disconnected: Promise<unknown>) {
  const sessions = new Map<string, boolean>()
  const creating = new Set<RequestId>()
  const watches = new Map<string, string>()
  const sampling = new Map<RequestId, Sampling>()
  const active = new Set<string>()
  const awaiting = new Map<string, { done: Promise<void>; ack(): void }>()
  const stop = Promise.withResolvers<void>()

  function publish(sample: Sampling, window: GenerationWindow) {
    active.delete(sample.sessionId)
    if (socket.destroyed || socket.readableEnded) return
    const frame = { type: 'snapshot' as const, attemptId: sample.attemptId, window }
    const acknowledged = Promise.withResolvers<void>()
    const retry = setTimeout(() => sendExecutorFrame(socket, frame), 250).unref()
    const timeout = setTimeout(acknowledged.resolve, 1000).unref()
    const done = acknowledged.promise.finally(() => {
      clearTimeout(retry)
      clearTimeout(timeout)
      awaiting.delete(sample.attemptId)
    })
    awaiting.set(sample.attemptId, { done, ack: acknowledged.resolve })
    sendExecutorFrame(socket, frame)
  }

  const input = decodeExecutorAcp(gatewayFrame, (frame) => {
    if (frame.type === 'stop') stop.resolve()
    else if (frame.type === 'ack') awaiting.get(frame.attemptId)?.ack()
    else if (sessions.has(frame.sessionId) && !active.has(frame.sessionId) && watches.size < 512) {
      watches.set(frame.sessionId, frame.attemptId)
    }
  })
  // Observe only requests that have passed the existing ACP scope checks.
  const outbound = routerWire((frame) => {
    const id = requestId(frame.id)
    if (id === undefined) return
    if (frame.method === 'session/new' && creating.size < 512) creating.add(id)
    if (frame.method !== 'session/prompt' || !isRecord(frame.params) || typeof frame.params.sessionId !== 'string') return
    const sessionId = frame.params.sessionId
    const attemptId = watches.get(sessionId)
    const fresh = sessions.get(sessionId)
    watches.delete(sessionId)
    if (fresh === undefined) return
    sessions.set(sessionId, false)
    if (!attemptId || active.has(sessionId) || sampling.has(id)) return
    active.add(sessionId)
    const counter = storage?.(sessionId)
    const mark = counter ? counter.baseline(fresh) : 'unavailable'
    sampling.set(id, { attemptId, sessionId, collect: () => counter
      ? counter.window(mark) : { capture: 'unavailable', rows: [] } })
  })
  const inbound = routerWire((frame) => {
    if ('method' in frame || (!('result' in frame) && !('error' in frame))) return
    const id = requestId(frame.id)
    if (id === undefined) return
    if (creating.delete(id) && isRecord(frame.result)) {
      const sessionId = usageIdentifier(frame.result.sessionId)
      if (sessionId && !sessions.has(sessionId)) sessions.set(sessionId, true)
    }
    const sample = sampling.get(id)
    if (!sample) return
    sampling.delete(id)
    publish(sample, sample.collect())
  })
  const output = encodeExecutorAcp()
  const fail = () => stop.resolve()
  for (const stream of [input, guard, outbound, child.stdin, child.stdout, inbound, output]) stream.on('error', fail)
  socket.pipe(input, { end: false }).pipe(guard).pipe(outbound).pipe(child.stdin)
  child.stdout.pipe(inbound).pipe(output).pipe(socket, { end: false })
  try {
    const natural = await Promise.race([child.closed.then(() => true), disconnected.then(() => false), stop.promise.then(() => false)])
    if (natural) {
      await Promise.race([finished(output, { cleanup: true }).catch(() => undefined), delay(250, undefined, { ref: false })])
    }
  } finally {
    input.unpipe(guard)
    guard.destroy()
    outbound.destroy()
    child.stdout.unpipe(inbound)
    child.stdout.resume()
    inbound.destroy()
    output.destroy()
    try { await child.stop() }
    finally {
      for (const sample of sampling.values()) publish(sample, sample.collect())
      sendExecutorFrame(socket, { type: 'ended' })
      await Promise.race([
        Promise.all([...awaiting.values()].map(({ done }) => done)), disconnected, delay(1050, undefined, { ref: false }),
      ])
      socket.unpipe(input)
      input.destroy()
    }
  }
}
