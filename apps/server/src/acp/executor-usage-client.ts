import type { Socket } from 'node:net'
import type { GenerationWindow } from '../db/agy-usage-counts.ts'
import { usageIdentifier } from '../model-usage-values.ts'
import {
  decodeExecutorAcp, encodeExecutorAcp, sendExecutorFrame, supervisorFrame,
} from './executor-usage-wire.ts'
import type { PromptUsageSource } from './prompt-usage.ts'

function unavailable(): GenerationWindow { return { capture: 'unavailable', rows: [] } }

export function executorUsageClient(socket: Socket, processId: string, pull = false) {
  const pending = new Map<string, { reply: ReturnType<typeof Promise.withResolvers<GenerationWindow>>; received: boolean }>()
  const exit = { code: null, signal: null }
  const ended = Promise.withResolvers<typeof exit>()
  const disconnected = Promise.withResolvers<void>()
  let agentEnded = false
  const storage = Promise.withResolvers<boolean>()
  const stdin = encodeExecutorAcp()
  const stdout = decodeExecutorAcp(supervisorFrame, (frame) => {
    if (frame.type === 'ended') {
      agentEnded = true
      ended.resolve(exit)
      return
    }
    if (frame.type === 'storage') { storage.resolve(frame.stored); return }
    const entry = pending.get(frame.attemptId)
    if (entry) {
      entry.received = true
      entry.reply.resolve(frame.window)
    }
  })
  socket.once('close', () => {
    storage.resolve(false)
    ended.resolve(exit)
    disconnected.resolve()
    for (const { reply } of pending.values()) reply.resolve(unavailable())
    pending.clear()
    stdin.destroy()
    stdout.end()
  })
  stdin.on('close', () => { if (!agentEnded) socket.destroy() })
  stdin.on('error', () => socket.destroy()).pipe(socket, { end: false })
  stdout.on('error', () => socket.destroy())
  socket.pipe(stdout, { end: false })

  const usageSource: PromptUsageSource = {
    processId,
    begin(attemptId, sessionId) {
      if (!usageIdentifier(sessionId) || socket.destroyed || pending.size >= 512) return { collect: unavailable }
      const waiter = Promise.withResolvers<GenerationWindow>()
      const entry = { reply: waiter, received: false }
      pending.set(attemptId, entry)
      sendExecutorFrame(socket, { type: 'watch', attemptId, sessionId })
      return {
        async collect() {
          if (pull && !agentEnded) sendExecutorFrame(socket, { type: 'collect', attemptId })
          const timeout = setTimeout(() => {
            pending.delete(attemptId)
            waiter.resolve(unavailable())
          }, 1000).unref()
          try { return await waiter.promise }
          finally { clearTimeout(timeout) }
        },
        acknowledge() {
          if (pending.delete(attemptId) && entry.received) sendExecutorFrame(socket, { type: 'ack', attemptId })
        },
      }
    },
  }
  return {
    stdin, stdout, usageSource, closed: ended.promise, disconnected: disconnected.promise, stored: () => storage.promise, drained: () => agentEnded,
    async stop(retain = false) {
      sendExecutorFrame(socket, { type: 'stop', ...(retain && { retain: true }) })
      const timeout = setTimeout(() => socket.destroy(), 2500).unref()
      try { await ended.promise }
      finally { clearTimeout(timeout) }
    },
  }
}
