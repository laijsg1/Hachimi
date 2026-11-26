#!/usr/bin/env node
import { z } from 'zod'
import { dumpPrompt, readScenario, recordEffect } from './scenario.ts'
import { waitAtGate, waitForCancellation } from './gate.ts'
import { incoming, send, sendError } from './wire.ts'
import type { RpcId } from './wire.ts'

const initializeParams = z.object({ protocolVersion: z.literal(1) })
const newSessionParams = z.object({ cwd: z.string().min(1), mcpServers: z.array(z.unknown()) })
const sessionParams = z.object({ sessionId: z.string() })
const promptParams = sessionParams.extend({ prompt: z.array(z.unknown()) })
const outcomeSchema = z.object({
  outcome: z.discriminatedUnion('outcome', [
    z.object({ outcome: z.literal('selected'), optionId: z.string() }),
    z.object({ outcome: z.literal('cancelled') }),
  ]),
})

type PermissionResponse = z.infer<typeof outcomeSchema>

const scenario = await readScenario(process.env.FAKE_AGY_SCENARIO)
const sessions = new Set<string>()
const active = new Map<string, AbortController>()
const pending = new Map<RpcId, (result: unknown) => void>()
let initialized = false
let nextPermission = 0

function requestPermission(params: unknown, signal: AbortSignal) {
  signal.throwIfAborted()
  const id = 'fake-permission-' + ++nextPermission
  return new Promise<PermissionResponse>((resolve, reject) => {
    function onAbort() {
      pending.delete(id)
      send({ method: '$/cancel_request', params: { requestId: id } })
      reject(signal.reason)
    }

    pending.set(id, (result) => {
      signal.removeEventListener('abort', onAbort)
      const response = outcomeSchema.safeParse(result)
      if (response.success) resolve(response.data)
      else reject(new Error('审批响应缺失或无效'))
    })
    signal.addEventListener('abort', onAbort, { once: true })
    send({ method: 'session/request_permission', id, params })
  })
}

async function prompt(id: RpcId, sessionId: string, blocks: unknown[]) {
  if (active.has(sessionId)) {
    sendError(id, -32000, 'Session already processing a prompt')
    return
  }

  const controller = new AbortController()
  const { signal } = controller
  active.set(sessionId, controller)
  let phase = 'dump'
  try {
    await dumpPrompt(process.env.FAKE_AGY_DUMP, blocks)
    for (const step of scenario.steps) {
      phase = step.type
      signal.throwIfAborted()
      if (step.type === 'update') send({ method: 'session/update', params: { sessionId, update: step.update } })
      if (step.type === 'effect') await recordEffect(process.env.FAKE_AGY_DUMP, step.name)
      if (step.type === 'gate') await waitAtGate(process.env.FAKE_AGY_GATE_DIR, step.name, signal)
      if (step.type === 'permission') {
        const { outcome } = await requestPermission({
          sessionId, toolCall: step.toolCall, options: step.options,
        }, signal)
        if (outcome.outcome !== step.expect.outcome
          || (outcome.outcome === 'selected' && step.expect.outcome === 'selected' && outcome.optionId !== step.expect.optionId)) {
          sendError(id, -32000, 'Unexpected permission outcome')
          return
        }
      }
      if (step.type === 'fault') {
        if (step.mode === 'hang') await waitForCancellation(signal)
        if (step.mode === 'exit') process.exit(23)
        if (step.mode === 'invalid_json') process.stdout.write('fake-invalid-json\n')
        if (step.mode === 'rate_limit') {
          sendError(id, -32000, 'Rate limited', { status: 429 })
          return
        }
      }
    }
    send({ id, result: { stopReason: scenario.stopReason } })
  } catch (error) {
    if (signal.aborted) {
      send({ id, result: { stopReason: 'cancelled' } })
    } else {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
        && /^[A-Z0-9_]+$/u.test(error.code) ? error.code : undefined
      sendError(id, -32603, 'Scenario step failed (' + phase + (code ? ': ' + code : '') + ')')
    }
  } finally {
    active.delete(sessionId)
  }
}

for await (const message of incoming()) {
  if (!('method' in message)) {
    const resolve = pending.get(message.id)
    pending.delete(message.id)
    resolve?.('result' in message ? message.result : undefined)
    continue
  }

  const { id, method, params } = message
  if (method === 'session/cancel' && id === undefined) {
    const session = sessionParams.safeParse(params)
    if (session.success) active.get(session.data.sessionId)?.abort()
    continue
  }
  if (id === undefined) continue

  if (method === 'initialize') {
    if (!initializeParams.safeParse(params).success) {
      sendError(id, -32602, 'Unsupported protocol version')
      continue
    }
    initialized = true
    send({ id, result: {
      protocolVersion: 1, agentCapabilities: {}, authMethods: [],
      agentInfo: { name: 'fake-agy', version: '1.0.0' },
    } })
    continue
  }

  if (!initialized) {
    sendError(id, -32000, 'Initialize first')
    continue
  }

  if (method === 'session/new') {
    if (!newSessionParams.safeParse(params).success) {
      sendError(id, -32602, 'Invalid session parameters')
      continue
    }
    const sessionId = 'fake-session-' + (sessions.size + 1)
    sessions.add(sessionId)
    send({ id, result: { sessionId } })
    continue
  }

  if (method === 'session/prompt') {
    const parsed = promptParams.safeParse(params)
    if (!parsed.success || !sessions.has(parsed.data.sessionId)) {
      sendError(id, -32602, 'Unknown session or invalid prompt')
      continue
    }
    void prompt(id, parsed.data.sessionId, parsed.data.prompt)
    continue
  }

  sendError(id, -32601, 'Method not found')
}

for (const controller of active.values()) controller.abort()
