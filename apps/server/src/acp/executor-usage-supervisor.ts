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

export async function serveExecutorUsage(socket: Socket, child: Child, guard: Transform, storage: ReturnType<typeof generationStorage>, disconnected: Promise<unknown>,
  finishStorage?: (sessionId?: string, preservePrevious?: boolean) => Promise<boolean>, openedSession?: (sessionId: string) => void) {
  const sessions = new Map<string, boolean>()
  const opening = new Map<RequestId, { path: 'new' | 'resume' | 'load'; requestedId?: string }>()
  const watches = new Map<string, string>()
  const sampling = new Map<RequestId, Sampling>()
  const settledSamples = new Map<string, Sampling>()
  const active = new Set<string>()
  const unacknowledged = new Set<string>()
  const awaiting = new Map<string, { done: Promise<void>; ack(): void }>()
  const stop = Promise.withResolvers<void>()
  const prompts = new Map<RequestId, string>()
  let settledId: string | undefined
  let prompted = false
  let retain = false

  function publish(sample: Sampling, window: GenerationWindow) {
    active.delete(sample.sessionId)
    if (socket.destroyed || socket.readableEnded) return
    unacknowledged.add(sample.attemptId)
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
    if (frame.type === 'stop') {
      retain = frame.retain === true
      stop.resolve()
    }
    else if (frame.type === 'ack') {
      const pending = awaiting.get(frame.attemptId)
      if (pending) {
        unacknowledged.delete(frame.attemptId)
        pending.ack()
      }
    }
    else if (frame.type === 'collect') {
      const sample = settledSamples.get(frame.attemptId)
      if (sample) {
        settledSamples.delete(frame.attemptId)
        publish(sample, sample.collect())
      }
    } else if (sessions.has(frame.sessionId) && !active.has(frame.sessionId) && watches.size < 512) {
      watches.set(frame.sessionId, frame.attemptId)
    }
  })
  // Observe only requests that have passed the existing ACP scope checks.
  const outbound = routerWire((frame) => {
    const id = requestId(frame.id)
    if (id === undefined) return
    if (opening.size < 512) {
      if (frame.method === 'session/new') opening.set(id, { path: 'new' })
      else if ((frame.method === 'session/resume' || frame.method === 'session/load') && isRecord(frame.params)) {
        const requestedId = usageIdentifier(frame.params.sessionId)
        if (requestedId) opening.set(id, { path: frame.method === 'session/resume' ? 'resume' : 'load', requestedId })
      }
    }
    if (frame.method !== 'session/prompt' || !isRecord(frame.params) || typeof frame.params.sessionId !== 'string') return
    const sessionId = frame.params.sessionId
    prompted = true
    if (finishStorage) { prompts.set(id, sessionId); settledId = undefined }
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
    const opened = opening.get(id)
    opening.delete(id)
    if (opened && isRecord(frame.result) && !('error' in frame)) {
      const reported = frame.result.sessionId
      const sessionId = opened.requestedId ?? usageIdentifier(reported)
      if (sessionId && (reported === undefined || reported === sessionId)) {
        if (opened.path !== 'new' || !sessions.has(sessionId)) {
          sessions.set(sessionId, opened.path === 'new')
          openedSession?.(sessionId)
        }
      }
    }
    const promptSession = prompts.get(id)
    prompts.delete(id)
    if (promptSession && !('error' in frame) && isRecord(frame.result)
      && (frame.result.stopReason === 'end_turn' || frame.result.stopReason === 'cancelled')) settledId = promptSession
    const sample = sampling.get(id)
    if (!sample) return
    sampling.delete(id)
    if (finishStorage) settledSamples.set(sample.attemptId, sample)
    else publish(sample, sample.collect())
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
    let exited = false
    try { await child.stop()
      exited = true }
    finally {
      for (const sample of [...sampling.values(), ...settledSamples.values()]) publish(sample, sample.collect())
      sendExecutorFrame(socket, { type: 'ended' })
      await Promise.race([
        Promise.all([...awaiting.values()].map(({ done }) => done)), disconnected, delay(1050, undefined, { ref: false }),
      ])
      socket.unpipe(input)
      input.destroy()
      if (finishStorage) {
        const keep = exited && retain && unacknowledged.size === 0
        const stored = await finishStorage(keep ? settledId : undefined, keep && !prompted)
        sendExecutorFrame(socket, { type: 'storage', stored })
      }
    }
  }
}
