import type { Socket } from 'node:net'
import type { GenerationWindow } from '../db/agy-usage-counts.ts'
import { usageIdentifier } from '../model-usage-values.ts'
import {
  decodeExecutorAcp, encodeExecutorAcp, sendExecutorFrame, supervisorFrame,
} from './executor-usage-wire.ts'
import type { PromptUsageSource } from './prompt-usage.ts'

function unavailable(): GenerationWindow { return { capture: 'unavailable', rows: [] } }

export function executorUsageClient(socket: Socket, processId: string) {
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<GenerationWindow>>>()
  const exit = { code: null, signal: null }
  const ended = Promise.withResolvers<typeof exit>()
  let agentEnded = false
  const stdin = encodeExecutorAcp()
  const stdout = decodeExecutorAcp(supervisorFrame, (frame) => {
    if (frame.type === 'ended') {
      agentEnded = true
      ended.resolve(exit)
      return
    }
    pending.get(frame.attemptId)?.resolve(frame.window)
  })
  socket.once('close', () => {
    ended.resolve(exit)
    for (const waiter of pending.values()) waiter.resolve(unavailable())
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
      pending.set(attemptId, waiter)
      sendExecutorFrame(socket, { type: 'watch', attemptId, sessionId })
      return {
        async collect() {
          const timeout = setTimeout(() => {
            pending.delete(attemptId)
            waiter.resolve(unavailable())
          }, 1000).unref()
          try { return await waiter.promise }
          finally { clearTimeout(timeout) }
        },
        acknowledge() {
          if (pending.delete(attemptId)) sendExecutorFrame(socket, { type: 'ack', attemptId })
        },
      }
    },
  }
  return {
    stdin, stdout, usageSource, closed: ended.promise, drained: () => agentEnded,
    async stop() {
      sendExecutorFrame(socket, { type: 'stop' })
      const timeout = setTimeout(() => socket.destroy(), 2500).unref()
      try { await ended.promise }
      finally { clearTimeout(timeout) }
    },
  }
}
