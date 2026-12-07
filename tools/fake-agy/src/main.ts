#!/usr/bin/env node
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { readScenario, type Scenario } from './scenario.ts'
import { waitAtGate } from './gate.ts'
import { incoming, send, sendError } from './wire.ts'
import { authSimulation, fakeAuthenticate, fakeAuthMethods, isSignedIn, runFakeLogin, setAuthState } from './auth.ts'
import { runFakeUsage } from './usage.ts'
import { requireProfile, setGeminiDir } from './profile.ts'
import { advertisedModes, configOptions, modeParams, modelParams, notifyConfig, offeredModels } from './acp-config.ts'
import { createSessionStore } from './session-store.ts'
import type { Session } from './session-store.ts'
import { executePrompt } from './execute-prompt.ts'
import type { RpcId } from './wire.ts'

const initializeParams = z.object({ protocolVersion: z.literal(1) })
const sessionParams = z.object({ sessionId: z.string() })
const promptParams = sessionParams.extend({ prompt: z.array(z.unknown()) })
const outcomeSchema = z.object({
  outcome: z.discriminatedUnion('outcome', [
    z.object({ outcome: z.literal('selected'), optionId: z.string() }),
    z.object({ outcome: z.literal('cancelled') }),
  ]),
})

type PermissionResponse = z.infer<typeof outcomeSchema>
let scenario: Scenario
let geminiDir: string | undefined
let login = false
let routerAgent = false
let zeroToolAgent = false
try {
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    const config = await readScenario(process.env.FAKE_AGY_SCENARIO, process.env.FAKE_AGY_SCENARIO_JSON, false)
    process.stdout.write(config.version + '\n')
    process.exit(0)
  }
  if (['-p', '--print'].includes(process.argv[2] ?? '')) process.exit(await runFakeUsage(process.argv.slice(2)))
  if (process.argv[2] !== 'acp') throw new Error('Expected acp subcommand')
  if (process.argv.slice(3).some((arg) => /^--?mode(?:=|$)/u.test(arg))) {
    throw new Error('Error: flags provided but not defined: -mode')
  }
  const { values } = parseArgs({ args: process.argv.slice(3), options: {
    'gemini-dir': { type: 'string' },
    'include-default-customizations': { type: 'string' },
    sandbox: { type: 'boolean' }, stdio: { type: 'boolean' }, agent: { type: 'string' }, login: { type: 'boolean' },
  } })
  geminiDir = values['gemini-dir']
  setGeminiDir(geminiDir)
  const customizations = values['include-default-customizations']
  if (customizations !== undefined && !['true', 'false'].includes(customizations)) throw new Error('Invalid default-customizations flag')
  const scoped = customizations === 'false'
  zeroToolAgent = values.agent === 'hachimi-zero-tool'
  routerAgent = values.agent === 'hachimi-router' || values.agent === 'hachimi-zero-tool' || (scoped && basename(process.cwd()) === 'router-empty')
  login = authSimulation && values.login === true
  if (values.login && !login) throw new Error('Auth simulation disabled')
  if (values.agent && !['hachimi-workbench', 'hachimi-router', 'hachimi-zero-tool'].includes(values.agent)) throw new Error('Unsupported agent')
  scenario = login ? await readScenario(undefined) : await readScenario(process.env.FAKE_AGY_SCENARIO, process.env.FAKE_AGY_SCENARIO_JSON)
  if (scoped || values.agent) await requireProfile(routerAgent, scoped, values.agent, scenario.version !== '1.0.0')
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'Invalid ACP command') + '\n')
  process.exit(1)
}

if (login) {
  await isSignedIn()
  process.exit(await runFakeLogin())
}

async function refreshScenario() {
  if (!process.env.FAKE_AGY_SCENARIO) return
  scenario = await readScenario(process.env.FAKE_AGY_SCENARIO, process.env.FAKE_AGY_SCENARIO_JSON, false)
}
const sessions = createSessionStore(() => scenario, routerAgent, zeroToolAgent, geminiDir)
const active = new Map<string, { controller: AbortController; stuckCancel: boolean }>()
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
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, ...(authSimulation ? { auth: { logout: {} } } : {}), _meta: { antigravity: { systemPrompt: { append: true } } } },
      authMethods: authSimulation ? fakeAuthMethods : [],
      agentInfo: { name: 'fake-agy', version: scenario.version },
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
  if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
    await refreshScenario()
    if (authSimulation && !await isSignedIn()) sendError(id, -32000, 'Authentication required')
    else await sessions.open(id, method, params, (sessionId) => active.has(sessionId))
    continue
  }

  if (method === 'session/set_mode') {
    const parsed = modeParams.safeParse(params)
    const session = parsed.success ? sessions.get(parsed.data.sessionId) : undefined
    if (!parsed.success || !session || !advertisedModes(scenario).includes(parsed.data.modeId)) {
      sendError(id, -32602, 'Unknown session or mode')
      continue
    }
    const { sessionId, modeId } = parsed.data
    const changed = session.mode !== modeId
    session.mode = modeId
    if (changed && !active.has(sessionId)) {
      try { await sessions.saveConfig(session) }
      catch { sendError(id, -32603, 'Session configuration could not be saved'); continue }
    }
    send({ id, result: {} })
    if ((changed || modeId === 'auto') && scenario.modeConfirmation) send({ method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: modeId },
    } })
    continue
  }

  if (method === 'session/set_config_option') {
    const parsed = modelParams.safeParse(params)
    const session = parsed.success ? sessions.get(parsed.data.sessionId) : undefined
    if (!parsed.success || !session || session.model === null
      || (parsed.data.configId === 'model' && !offeredModels(scenario, routerAgent).includes(parsed.data.value))) {
      sendError(id, -32602, 'Unknown session or model')
      continue
    }
    if (parsed.data.configId !== 'model' && (session.model === 'claude-sonnet-4-6' || /orchestrator/iu.test(session.model)
      || (session.model === 'gemini-4-neon' && parsed.data.value === 'high')
      || (routerAgent && parsed.data.configId !== (session.model === 'gemini-4-neon' ? 'effort' : 'thinking-mode')))) {
      sendError(id, -32602, 'Thought level unavailable')
      continue
    }
    const requested = parsed.data
    async function apply(target: Session) {
      if (scenario.acceptConfigOption) {
        if (requested.configId === 'model') {
          target.model = requested.value
          if (target.model === 'gemini-4-neon' && target.thoughtLevel === 'high') target.thoughtLevel = 'medium'
        } else target.thoughtLevel = requested.value
      }
      if (!active.has(requested.sessionId)) await sessions.saveConfig(target)
      notifyConfig(requested.sessionId, target, scenario, routerAgent)
      send({ id, result: { configOptions: configOptions(target, scenario, routerAgent) } })
    }
    const gate = await sessions.configGate(session)
    if (gate) {
      void waitAtGate(process.env.FAKE_AGY_GATE_DIR, gate, AbortSignal.timeout(10_000))
        .then(() => apply(session)).catch(() => sendError(id, -32603, 'Config gate or save failed'))
    } else {
      try { await apply(session) }
      catch { sendError(id, -32603, 'Session configuration could not be saved') }
    }
    continue
  }

  if (method === 'session/prompt') {
    await refreshScenario()
    const parsed = promptParams.safeParse(params)
    const session = parsed.success ? sessions.get(parsed.data.sessionId) : undefined
    if (!parsed.success || !session) {
      sendError(id, -32602, 'Unknown session or invalid prompt')
      continue
    }
    void executePrompt({ scenario, sessions, active, requestPermission }, id, parsed.data.sessionId, parsed.data.prompt, session)
    continue
  }

  sendError(id, -32601, 'Method not found')
}

for (const { controller } of active.values()) controller.abort()
