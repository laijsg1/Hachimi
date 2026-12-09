import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { advertisedModes, configOptions, modeIds, notifyConfig, offeredModels, thoughtLevels } from './acp-config.ts'
import { mountMcp } from './mcp.ts'
import type { Scenario } from './scenario.ts'
import { createGenerationWriter } from './generation-db.ts'
import { fakeTier } from './usage.ts'
import { send, sendError } from './wire.ts'
import type { RpcId } from './wire.ts'

const newParams = z.object({ cwd: z.string().min(1), mcpServers: z.array(z.unknown()) })
const restoreParams = newParams.extend({ sessionId: z.uuid() })
const chunk = z.object({
  sessionUpdate: z.enum(['user_message_chunk', 'agent_message_chunk']),
  content: z.object({ type: z.literal('text'), text: z.string() }),
})
const stored = z.strictObject({
  cwd: z.string(), mode: z.enum(modeIds), model: z.string().min(1).nullable(), thoughtLevel: z.enum(thoughtLevels).nullable(),
  used: z.int().nonnegative().default(0),
  history: z.array(chunk),
})

export type HistoryChunk = z.infer<typeof chunk>
export type Session = z.infer<typeof stored> & {
  id: string
  zeroTool: boolean
  zeroToolAgent: boolean
  writeGeneration?: Awaited<ReturnType<typeof createGenerationWriter>>
  hasConfigGate?: boolean
  mcp: Awaited<ReturnType<typeof mountMcp>>
}

export function createSessionStore(currentScenario: () => Scenario, routerAgent: boolean, zeroToolAgent: boolean, geminiDir?: string) {
  const storageRoot = geminiDir === undefined ? homedir() : dirname(geminiDir)
  const directory = geminiDir !== undefined ? join(storageRoot, '.fake-agy', 'sessions') : Promise.all([realpath(storageRoot), realpath(userInfo().homedir)])
    .then(([home, accountHome]) => home === accountHome ? undefined : join(home, '.fake-agy', 'sessions'))
    .catch(() => undefined)
  const live = new Map<string, Session>()
  const statePath = (folder: string, id: string) => join(folder, id + '.json')

  // Exclusive claims also count correctly when two cold processes start together.
  async function hideColdConfig(attempts: number) {
    if (!attempts) return false
    const root = process.env.FAKE_AGY_GATE_DIR ?? await directory
    if (!root) throw new Error('Cold attempts require an isolated HOME or gate directory')
    const claims = join(root, 'cold-config-attempts')
    await mkdir(claims, { recursive: true, mode: 0o700 })
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await writeFile(join(claims, String(attempt)), '', { flag: 'wx', mode: 0o600 })
        return true
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      }
    }
    return false
  }

  function snapshot(session: Session, history = session.history) {
    const { cwd, mode, model, thoughtLevel } = session
    return { cwd, mode, model, thoughtLevel, history, used: session.used }
  }

  async function save(session: Session, history: HistoryChunk[]) {
    const folder = await directory
    if (!folder) return
    const temporary = join(folder, randomUUID() + '.tmp')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    try {
      await writeFile(temporary, JSON.stringify(snapshot(session, history)), { flag: 'wx', mode: 0o600 })
      await rename(temporary, statePath(folder, session.id))
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async function restore(id: string) {
    const session = live.get(id)
    if (session) return snapshot(session)
    const folder = await directory
    if (folder) return readFile(statePath(folder, id), 'utf8')
      .then((text) => stored.parse(JSON.parse(text))).catch(() => undefined)
  }

  return {
    get: (id: string) => live.get(id),
    keys: () => live.keys(),
    saveConfig: (session: Session) => save(session, session.history),
    async configGate(session: Session) {
      const root = process.env.FAKE_AGY_GATE_DIR
      if (!root || !session.hasConfigGate) return
      session.hasConfigGate = false
      for (const name of currentScenario().configGates) {
        const claimed = await writeFile(join(root, name + '.assigned'), '', { flag: 'wx', mode: 0o600 }).then(() => true, (error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false
          throw error
        })
        if (claimed) return name
      }
    },
    async record(session: Session, messages: HistoryChunk[], compacted: boolean) {
      const reply = messages.filter(({ sessionUpdate }) => sessionUpdate === 'agent_message_chunk')
        .map(({ content }) => content.text).join('')
      const history = [...(compacted ? [] : session.history), ...[
        ...messages.filter(({ sessionUpdate }) => sessionUpdate === 'user_message_chunk'),
        ...(reply ? [{ sessionUpdate: 'agent_message_chunk' as const, content: { type: 'text' as const, text: reply } }] : []),
      ].map(({ sessionUpdate, content }) => ({
        sessionUpdate, content: { type: content.type, text: session.mcp.redact(content.text) },
      }))]
      await save(session, history)
      session.history = history
    },
    async open(id: RpcId, method: 'session/new' | 'session/load' | 'session/resume', params: unknown, busy: (id: string) => boolean) {
      const scenario = currentScenario()
      const parsed = (method === 'session/new' ? newParams : restoreParams).safeParse(params)
      if (!parsed.success) return sendError(id, -32602, 'Invalid session parameters')
      const { cwd, mcpServers } = parsed.data
      const restoredId = 'sessionId' in parsed.data ? String(parsed.data.sessionId) : undefined
      if (restoredId && busy(restoredId)) return sendError(id, -32000, 'Session already processing a prompt')
      const saved = restoredId ? await restore(restoredId) : undefined
      if (restoredId && !saved) return sendError(id, -32002, 'Unknown session')
      if (saved && saved.cwd !== cwd) return sendError(id, -32602, 'Session cwd changed')
      const sessionId = restoredId ?? randomUUID()
      const mcp = await mountMcp(zeroToolAgent ? [] : mcpServers, sessionId, cwd, scenario).catch(() => undefined)
      if (!mcp) return sendError(id, -32000, 'MCP session setup failed')
      const offered = offeredModels(scenario, routerAgent)
      const defaultModel = offered.includes('gemini-4-hydrogen') ? 'gemini-4-hydrogen' : offered[0] ?? 'gemini-4-hydrogen'
      const restoredModel = saved?.model && offered.includes(saved.model) ? saved.model : defaultModel
      const session: Session = {
        id: sessionId, cwd, mcp, used: 0, zeroToolAgent, zeroTool: zeroToolAgent || (routerAgent && mcpServers.length === 0),
        mode: scenario.sessionMode === 'unconfirmed' ? 'default' : scenario.sessionMode,
        model: defaultModel, thoughtLevel: routerAgent ? 'low' : 'medium', history: [],
        ...saved, ...(saved?.model !== undefined && { model: saved.model === null ? null : restoredModel }),
        ...(saved?.model && scenario.resumeOffersNeon && { model: 'gemini-4-neon' as const }), hasConfigGate: !restoredId && !routerAgent && Boolean(scenario.configGates.length),
      }
      try {
        if (!restoredId && await hideColdConfig(scenario.hideConfigAttempts)) {
          session.model = null
          session.thoughtLevel = null
        }
        if (scenario.writeGenMetadata) {
          if (!await directory) throw new Error('Generation metadata requires an isolated HOME')
          session.writeGeneration = await createGenerationWriter(storageRoot, sessionId)
        }
        if (!restoredId) await save(session, [])
      } catch { return sendError(id, -32603, 'Session could not be saved') }
      live.set(sessionId, session)
      if (method === 'session/load') {
        for (const update of session.history) send({ method: 'session/update', params: { sessionId, update } })
      }
      notifyConfig(sessionId, session, scenario, routerAgent)
      send({ id, result: {
        ...(!restoredId && { sessionId }),
        ...(scenario.sessionMode !== 'unconfirmed' && { modes: { currentModeId: session.mode, availableModes: advertisedModes(scenario).map((mode) => ({ id: mode, name: mode })) } }),
        ...((session.model === null || !(routerAgent && scenario.routerHideConfig)) && { configOptions: configOptions(session, scenario, routerAgent) }),
        _meta: { antigravity: { tier: fakeTier }, ...(mcpServers.length && { 'hachimi/mcp': mcp.report }) },
      } })
    },
  }
}
