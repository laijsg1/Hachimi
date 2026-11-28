#!/usr/bin/env node
import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { dumpPrompt, parsePrompt, readScenario, recordEffect } from './scenario.ts'
import { waitAtGate, waitForCancellation } from './gate.ts'
import { incoming, resultStderr, send, sendError } from './wire.ts'
import { mcpCall, mountMcp, promptMcp } from './mcp.ts'
import { authSimulation, fakeAuthenticate, fakeAuthMethods, isSignedIn, runFakeLogin, setAuthState } from './auth.ts'
import { fakeTier, runFakeUsage } from './usage.ts'
import { requireProfile } from './profile.ts'
import { coordCall, intentReply, readIntentPrompt } from './router-scenario.ts'
import { exerciseProject, exerciseThreadRead } from './thread-scenario.ts'
import { ambientReply, readAmbientPrompt } from './ambient-scenario.ts'
import { memoryReply, readMemoryPrompt } from './memory-scenario.ts'
import type { RpcId } from './wire.ts'

const initializeParams = z.object({ protocolVersion: z.literal(1) })
const newSessionParams = z.object({ cwd: z.string().min(1), mcpServers: z.array(z.unknown()) })
const sessionParams = z.object({ sessionId: z.string() })
const modeIds = ['default', 'accept-edits', 'plan'] as const
const modeParams = sessionParams.extend({ modeId: z.enum(modeIds) })
const modelIds = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'claude-sonnet-4-6', 'gemini-4-neon', 'gemini-4-carbon'] as const
const thoughtLevels = ['low', 'medium', 'high'] as const
const modelParams = z.discriminatedUnion('configId', [
  sessionParams.extend({ configId: z.literal('model'), value: z.enum(modelIds) }),
  sessionParams.extend({ configId: z.enum(['thinking-mode', 'effort']), value: z.enum(thoughtLevels) }),
])
const promptParams = sessionParams.extend({ prompt: z.array(z.unknown()) })
const outcomeSchema = z.object({
  outcome: z.discriminatedUnion('outcome', [
    z.object({ outcome: z.literal('selected'), optionId: z.string() }),
    z.object({ outcome: z.literal('cancelled') }),
  ]),
})

type PermissionResponse = z.infer<typeof outcomeSchema>
let login = false
let routerAgent = false
try {
  if (['-p', '--print'].includes(process.argv[2] ?? '')) process.exit(await runFakeUsage(process.argv.slice(2)))
  if (process.argv[2] !== 'acp') throw new Error('Expected acp subcommand')
  if (process.argv.slice(3).some((arg) => /^--?mode(?:=|$)/u.test(arg))) {
    throw new Error('Error: flags provided but not defined: -mode')
  }
  const { values } = parseArgs({ args: process.argv.slice(3), options: {
    'include-default-customizations': { type: 'string' },
    sandbox: { type: 'boolean' }, stdio: { type: 'boolean' }, agent: { type: 'string' }, login: { type: 'boolean' },
  } })
  const customizations = values['include-default-customizations']
  if (customizations !== undefined && !['true', 'false'].includes(customizations)) throw new Error('Invalid default-customizations flag')
  const scoped = customizations === 'false'
  routerAgent = values.agent === 'hachimi-router' || (scoped && basename(process.cwd()) === 'router-empty')
  login = authSimulation && values.login === true
  if (values.login && !login) throw new Error('Auth simulation disabled')
  if (values.agent && !['hachimi-workbench', 'hachimi-router'].includes(values.agent)) throw new Error('Unsupported agent')
  if ((scoped || values.agent) && process.env.FAKE_AGY_REQUIRE_PROFILE === '1') await requireProfile(routerAgent, scoped)
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'Invalid ACP command') + '\n')
  process.exit(1)
}

if (login) {
  await isSignedIn()
  process.exit(await runFakeLogin())
}

const scenario = await readScenario(process.env.FAKE_AGY_SCENARIO)
type Session = { configGate?: string; zeroTool: boolean; mode: typeof modeIds[number]; model: typeof modelIds[number]; thoughtLevel: typeof thoughtLevels[number]; cwd: string; mcp: Awaited<ReturnType<typeof mountMcp>> }
const sessions = new Map<string, Session>()
const active = new Map<string, { controller: AbortController; stuckCancel: boolean }>()
const pending = new Map<RpcId, (result: unknown) => void>()
let initialized = false
let nextPermission = 0
function configOptions(session: Session) {
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: session.model,
      options: modelIds.filter((id) => !routerAgent || !scenario.routerModelMenu || scenario.routerModelMenu.includes(id)).map((value) => ({ value, name: value,
        ...(value === 'gemini-4-carbon' && { _meta: { 'hachimi/model-capabilities': { multimodal: false, desktop: false } } }),
      })) },
    ...(session.model === 'claude-sonnet-4-6' ? [] : [{
      id: routerAgent && session.model === 'gemini-4-neon' ? 'effort' : 'thinking-mode', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: session.thoughtLevel,
      options: thoughtLevels.filter((value) => session.model === 'gemini-4-neon' ? value !== 'high' && (!routerAgent || scenario.routerNeonMedium || value !== 'medium')
        : !routerAgent || session.model !== 'gemini-4-hydrogen' || value !== 'medium')
        .map((value) => ({ value, name: value })),
    }]),
    ...(scenario.sessionMode === 'unconfirmed' ? [] : [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: session.mode,
      options: modeIds.map((value) => ({ value, name: value })) }]),
  ]
}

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

function untrustedAttachment(text: string) {
  return /^<untrusted_data_([a-f0-9]{16}) data_only="true">([\s\S]*)<\/untrusted_data_\1>$/u.exec(text)?.[2]
}
async function prompt(id: RpcId, sessionId: string, content: unknown[], session: Session) {
  if (active.has(sessionId)) {
    sendError(id, -32000, 'Session already processing a prompt')
    return
  }

  const controller = new AbortController()
  const { signal } = controller
  const update = (value: object) => send({ method: 'session/update', params: { sessionId, update: value } })
  let phase: string = 'dump'
  let toolCount = 0
  try {
    const { blocks, text: rawText, channel: role } = parsePrompt(content)
    const intent = session.zeroTool ? readIntentPrompt(rawText) : undefined
    const memory = session.zeroTool ? readMemoryPrompt(rawText) : undefined
    const ambient = session.zeroTool ? readAmbientPrompt(rawText) : undefined
    const channel = ambient?.channel ?? memory?.channel ?? (intent ? 'intent' : session.zeroTool && rawText.startsWith('TASK_THREAD_TITLE\n') ? 'thread_title' : role)
    const text = memory?.userText ?? intent?.originUserText ?? rawText
    const execution = scenario.variants.find((variant) => (!variant.channel || variant.channel === channel)
      && (!variant.ambientContains || ambient?.input.includes(variant.ambientContains))
      && (!variant.activeMemoryKey || (memory?.channel === 'memory_extract'
        && memory.activeItems.some(({ factKey }) => factKey === variant.activeMemoryKey)))
      && (!variant.model || variant.model === session.model) && (!variant.startsWith || text.startsWith(variant.startsWith))) ?? scenario
    active.set(sessionId, { controller, stuckCancel: execution.stuckCancel })
    const dump = process.env.FAKE_AGY_DUMP
    const dumpSuffix = memory ? '.memory' : intent ? '.intent' : ''
    await dumpPrompt(dump ? dump + dumpSuffix : undefined, blocks, sessionId, session.cwd)
    if ((intent || memory) && execution === scenario) {
      const reply = memory ? memoryReply(memory) : intentReply(intent)
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(reply) } })
      send({ id, result: { stopReason: 'end_turn' } })
      return
    }
    if (scenario.usage) update({ sessionUpdate: 'usage_update', used: 12, size: 1000, usage: { inputTokens: 10, outputTokens: 2 } })
    const directive = channel === 'worker' ? promptMcp(text) : undefined
    for (const step of directive ? [...execution.steps, directive] : execution.steps) {
      phase = step.type
      signal.throwIfAborted()
      if (step.type === 'update') update(step.update)
      if (step.type === 'previous_update') {
        const previous = [...sessions.keys()].filter((key) => key !== sessionId).at(-1)
        if (previous) send({ method: 'session/update', params: { sessionId: previous, update: step.update } })
      }
      if (step.type === 'ambient_reply') {
        if (blocks.length !== 1) throw new Error('Expected one ambient input block')
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ambientReply(ambient, step) } })
      }
      if (step.type === 'memory_reply') {
        if (!memory || blocks.length !== 1) throw new Error('Expected one memory input block')
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(memoryReply(memory, step)) } })
      }
      if (step.type === 'thread_read') await exerciseThreadRead(step, text, blocks, session.mcp, sessionId + '-thread-' + ++toolCount, update, signal)
      if (step.type === 'project_probe') await exerciseProject(step, session.cwd, blocks, update)
      if (step.type === 'router_tool') update({ sessionUpdate: 'hachimi_router_tool', name: step.name, callId: step.callId, input: step.input })
      if (step.type === 'intent_tool' || step.type === 'coord_call') {
        const match = step.type === 'intent_tool' ? /^\/(stop|steer)\s+(\S+)\s+(\d+)(?:\s+([\s\S]+))?$/u.exec(text) : undefined
        const action = step.type === 'coord_call' ? { name: step.name, arguments: step.input } : match && {
          name: match[1] + '_worker', arguments: { expectedTurnId: match[2], expectedGeneration: Number(match[3]), ...(match[4] && { instruction: match[4] }) },
        }
        if (action) await coordCall(session.mcp, mcpCall.parse({ type: 'mcp_call', server: 'hachimi_coord', ...action }),
          sessionId + '-coord-' + ++toolCount, update, signal)
      }
      if (step.type === 'intent_reply') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(intentReply(intent, step)) } })
      }
      if (step.type === 'assert_blocks') {
        const images = blocks.filter(({ type }) => type === 'image')
        const texts = blocks.filter((block) => block.type === 'text'
          && String(block._meta?.['hachimi/context']).startsWith('attachment:'))
        if (images.length !== step.image || texts.length !== step.embeddedText
          || Object.entries(step.textBlocks ?? {}).some(([name, text]) => !blocks.some((block) =>
            block.type === 'text' && block._meta?.['hachimi/context'] === name
            && (name.startsWith('attachment:') ? untrustedAttachment(block.text) : block.text) === text))) {
          throw new Error('unexpected prompt blocks')
        }
      }
      if (step.type === 'report') {
        await writeFile(join(session.cwd, step.name), step.content)
        update({ sessionUpdate: 'agent_message_chunk', content: {
          type: 'text', text: '[' + step.label + '](reports/' + basename(session.cwd) + '/' + step.name + ')',
        } })
      }
      if (step.type === 'antigravity_amp_glitch') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '&_a_m_p_;_ ' + step.text } })
      }
      if (step.type === 'mcp_call') {
        const stop = /^\/stop (\S+) ([1-9]\d*)$/u.exec(text)
        const call = step.server === 'hachimi_coord' && step.name === 'stop_worker' && stop
          ? { ...step, arguments: { expectedTurnId: stop[1], expectedGeneration: Number(stop[2]) } } : step
        const toolCallId = sessionId + '-mcp-' + ++toolCount
        const result = call.server === 'hachimi_coord' ? await coordCall(session.mcp, call, toolCallId, update, signal)
          : await session.mcp.call(call, signal)
        if (step.capture) {
          const name = step.name + '.txt'
          resultStderr(result)
          await writeFile(join(session.cwd, name), result)
          update({ sessionUpdate: 'agent_message_chunk', content: {
            type: 'text', text: '\n[报告](reports/' + basename(session.cwd) + '/' + name + ')\n',
          } })
        }
        if (step.expectPrefix === undefined ? result !== step.expect : !result.startsWith(step.expectPrefix)) {
          throw new Error('Unexpected MCP tool result')
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: result } })
      }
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
    send({ id, result: { stopReason: execution.stopReason } })
  } catch (error) {
    if (signal.aborted) {
      send({ id, result: { stopReason: 'cancelled' } })
    } else {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
        && /^[A-Z0-9_]+$/u.test(error.code) ? error.code : undefined
      if (phase === 'project_probe' && error instanceof Error) return sendError(id, -32603, 'Project fixture: ' + error.message)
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
    const running = session.success ? active.get(session.data.sessionId) : undefined
    if (running && !running.stuckCancel) running.controller.abort()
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
      protocolVersion: 1,
      agentCapabilities: { ...(authSimulation ? { auth: { logout: {} } } : {}), _meta: { antigravity: { systemPrompt: { append: true } } } },
      authMethods: authSimulation ? fakeAuthMethods : [],
      agentInfo: { name: 'fake-agy', version: '1.0.0' },
    } })
    continue
  }

  if (!initialized) {
    sendError(id, -32000, 'Initialize first')
    continue
  }

  if (authSimulation && method === 'authenticate') {
    if (!z.strictObject({ methodId: z.literal('oauth-personal') }).safeParse(params).success) sendError(id, -32602, 'Invalid method')
    else {
      await fakeAuthenticate()
      send({ id, result: {} })
    }
    continue
  }
  if (authSimulation && method === 'logout') {
    await setAuthState('signed_out')
    send({ id, result: {} })
    continue
  }
  if (method === 'session/new') {
    if (authSimulation && !await isSignedIn()) {
      sendError(id, -32000, 'Authentication required')
      continue
    }
    const parsed = newSessionParams.safeParse(params)
    if (!parsed.success) {
      sendError(id, -32602, 'Invalid session parameters')
      continue
    }
    const sessionId = 'fake-session-' + (sessions.size + 1)
    const mcp = await mountMcp(parsed.data.mcpServers, sessionId).catch(() => undefined)
    if (!mcp) {
      sendError(id, -32000, 'MCP session setup failed')
      continue
    }
    const session: Session = { zeroTool: routerAgent && parsed.data.mcpServers.length === 0, mode: scenario.sessionMode === 'unconfirmed' ? 'default' : scenario.sessionMode, model: 'gemini-4-hydrogen', thoughtLevel: routerAgent ? 'low' : 'medium', cwd: parsed.data.cwd, mcp, configGate: scenario.configGates[sessions.size] }
    sessions.set(sessionId, session)
    send({ id, result: {
      sessionId,
      ...(scenario.sessionMode !== 'unconfirmed' && { modes: { currentModeId: session.mode, availableModes: modeIds.map((mode) => ({ id: mode, name: mode })) } }),
      ...(!(routerAgent && scenario.routerHideConfig) && { configOptions: configOptions(session) }),
      _meta: { antigravity: { tier: fakeTier }, ...(parsed.data.mcpServers.length && { 'hachimi/mcp': mcp.report }) },
    } })
    continue
  }

  if (method === 'session/set_mode') {
    const parsed = modeParams.safeParse(params)
    const session = parsed.success ? sessions.get(parsed.data.sessionId) : undefined
    if (!parsed.success || !session) {
      sendError(id, -32602, 'Unknown session or mode')
      continue
    }
    const { sessionId, modeId } = parsed.data
    const changed = session.mode !== modeId
    session.mode = modeId
    send({ id, result: {} })
    if (changed && scenario.modeConfirmation) send({ method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: modeId },
    } })
    continue
  }

  if (method === 'session/set_config_option') {
    const parsed = modelParams.safeParse(params)
    const session = parsed.success ? sessions.get(parsed.data.sessionId) : undefined
    if (!parsed.success || !session) {
      sendError(id, -32602, 'Unknown session or model')
      continue
    }
    if (parsed.data.configId !== 'model' && (session.model === 'claude-sonnet-4-6'
      || (session.model === 'gemini-4-neon' && parsed.data.value === 'high')
      || (routerAgent && parsed.data.configId !== (session.model === 'gemini-4-neon' ? 'effort' : 'thinking-mode')))) {
      sendError(id, -32602, 'Thought level unavailable')
      continue
    }
    const requested = parsed.data
    function apply(target: Session) {
      if (scenario.acceptConfigOption) {
        if (requested.configId === 'model') {
          target.model = requested.value
          if (target.model === 'gemini-4-neon' && target.thoughtLevel === 'high') target.thoughtLevel = 'medium'
        } else target.thoughtLevel = requested.value
      }
      send({ id, result: { configOptions: configOptions(target) } })
    }
    const gate = session.configGate
    session.configGate = undefined
    if (gate) {
      void waitAtGate(process.env.FAKE_AGY_GATE_DIR, gate, AbortSignal.timeout(10_000))
        .then(() => apply(session), () => sendError(id, -32603, 'Config gate failed'))
    } else apply(session)
    continue
  }

  if (method === 'session/prompt') {
    const parsed = promptParams.safeParse(params)
    const session = parsed.success ? sessions.get(parsed.data.sessionId) : undefined
    if (!parsed.success || !session) {
      sendError(id, -32602, 'Unknown session or invalid prompt')
      continue
    }
    void prompt(id, parsed.data.sessionId, parsed.data.prompt, session)
    continue
  }

  sendError(id, -32601, 'Method not found')
}

for (const { controller } of active.values()) controller.abort()
