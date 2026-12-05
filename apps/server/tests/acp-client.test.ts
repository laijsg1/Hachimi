import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { expect, it } from 'vitest'
import { connectAcpClient } from '../src/acp/acp-client.ts'
import { AgyAcpExecutor } from '../src/acp/agy-acp-executor.ts'

function acpFixture(meta: unknown, offer: object = { modes: { currentModeId: 'default' } }) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const messages: { id: number; method: string; params: unknown }[] = []
  const lines = createInterface({ input: stdin })
  lines.on('line', (line) => {
    const message: typeof messages[number] = JSON.parse(line)
    messages.push(message)
    const result = message.method === 'initialize'
      ? { protocolVersion: 1, _meta: meta }
      : message.method === 'session/set_mode' ? { currentModeId: (message.params as { modeId: string }).modeId }
        : { sessionId: 'session-' + message.id, ...offer }
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n')
  })
  const client = connectAcpClient({ stdin, stdout }, { onUpdate() {}, async onPermission() { return { outcome: 'cancelled' } } })
  return {
    client, messages,
    [Symbol.dispose]() { client.close(); lines.close(); stdin.destroy(); stdout.destroy() },
  }
}

const capability = (append: unknown) => ({ antigravity: { systemPrompt: { append } } })

it('appends system instructions on each session after affirmative capability negotiation only', async () => {
  using fixture = acpFixture(capability(true))
  const { client, messages } = fixture
  await client.initialize()
  for (const systemPromptAppend of ['Role instructions', '']) {
    const session = await client.newSession('/fixture', { systemPromptAppend, requireSystemPromptAppend: true, requireMode: false })
    expect(session.modeId).toBe('default')
    expect(messages.at(-1)).toMatchObject({
      method: 'session/new', params: { cwd: '/fixture', mcpServers: [], _meta: capability(systemPromptAppend) },
    })
  }
  await client.newSession('/fixture', { requireMode: false })
  expect(messages.at(-1)?.params).toEqual({ cwd: '/fixture', mcpServers: [] })
})

it.each([undefined, {}, capability(false), capability('true'), { 'antigravity.systemPrompt.append': true }])(
  'omits optional system instructions and rejects required append without an exact capability %j', async (meta) => {
    using fixture = acpFixture(meta)
    const { client, messages } = fixture
    await client.initialize()
    await expect(client.newSession('/fixture', { systemPromptAppend: 'Role instructions', requireSystemPromptAppend: true }))
      .rejects.toThrow('systemPrompt.append unavailable')
    expect(messages.map(({ method }) => method)).toEqual(['initialize'])
    await client.newSession('/fixture', { systemPromptAppend: 'Role instructions', requireMode: false })
    expect(messages.at(-1)?.params).toEqual({ cwd: '/fixture', mcpServers: [] })
  },
)

it('retains final usage on the stable SDK and drains cumulative notifications per concurrent session', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const lines = createInterface({ input: stdin })
  const requests = new Map<string, number>()
  const send = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const notified: string[] = []
  const client = connectAcpClient({ stdin, stdout }, {
    onUpdate(update) { notified.push(update.sessionId) },
    async onPermission() { return { outcome: 'cancelled' } },
  })
  try {
    lines.on('line', (line) => {
      const request: { id: number; params: { sessionId: string } } = JSON.parse(line)
      const { sessionId } = request.params
      requests.set(sessionId, request.id)
      for (const usage of [{ size: 1024, used: 100 }, { inputTokens: request.id + 11, cachedInputTokens: 6 }, { outputTokens: 8 }]) {
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', usage } } })
      }
      if (requests.size !== 2) return
      for (const [session, id] of [...requests].reverse()) {
        send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: id + 20, cachedReadTokens: session.length, outputTokens: 9 } } })
      }
    })
    const sessions = ['session-a', 'longer-session-b']
    const results = await Promise.all(sessions.map((session) => client.prompt(session, [{ type: 'text', text: session }], (counts) => {
      expect(notified.filter((seen) => seen === session)).toHaveLength(3)
      expect(counts).toEqual({ input: requests.get(session)! + 11, read: 6, output: 8, readConflict: false })
    })))
    for (const [index, session] of sessions.entries()) {
      expect(results[index]).toMatchObject({
        usage: { inputTokens: requests.get(session)! + 20, cachedReadTokens: session.length, outputTokens: 9 },
      })
    }
  } finally {
    client.close()
    lines.close()
    stdin.destroy()
    stdout.destroy()
  }
})

const modeMenu = { currentModeId: 'default', availableModes: [{ id: 'auto', name: 'Auto' }] }
const modeConfig = { type: 'select', category: 'mode', id: 'mode', name: 'Mode', currentValue: 'default', options: [{ value: 'auto', name: 'Auto' }] }

it.each([
  { offer: { modes: modeMenu }, requireMode: true, expected: 'auto' },
  { offer: { configOptions: [modeConfig] }, requireMode: true, expected: 'auto' },
  { offer: { modes: { ...modeMenu, currentModeId: 'auto' } }, requireMode: true, expected: 'auto' },
  { offer: { modes: { ...modeMenu, availableModes: [] } }, requireMode: true, expected: 'accept-edits' },
  { offer: { modes: modeMenu, configOptions: [modeConfig] }, requireMode: false, expected: 'default' },
])('negotiates $expected from $offer with requireMode=$requireMode', async ({ offer, requireMode, expected }) => {
  using fixture = acpFixture({}, offer)
  await fixture.client.initialize()
  const result = await fixture.client.newSession('/fixture', { preferredMode: 'auto', requireMode })
  expect(result.modeId).toBe(expected)
  const requests = fixture.messages.filter(({ method }) => method === 'session/set_mode').map(({ params }) => params)
  expect(requests).toEqual(requireMode ? [{ sessionId: result.sessionId, modeId: expected }] : [])
})

it.each([
  { advertiseAutoMode: true, update: 'auto', expected: 'completed' },
  { advertiseAutoMode: true, update: 'accept-edits', expected: 'interrupted_unknown' },
  { advertiseAutoMode: false, update: 'auto', expected: 'interrupted_unknown' },
])('locks the prepared worker session mode (auto advertised=$advertiseAutoMode, update=$update)', async ({ advertiseAutoMode, update, expected }) => {
  const cwd = await mkdtemp(join(tmpdir(), 'worker-acp-mode-'))
  const wireLog = join(cwd, 'wire')
  const fakeAgy = { scenarioPath: join(cwd, 'scenario.json'), dumpPath: join(cwd, 'dump'), gateDir: cwd, wireLog }
  const launch = { cwd, home: cwd, executable: process.execPath, fakeAgy,
    args: [fileURLToPath(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url)), 'acp'] }
  const worker = new AgyAcpExecutor({ ...launch, preferredMode: 'auto',
    scopedLaunch: async () => ({ options: launch, cleanup: async () => {} }),
  }, () => {}, () => {})
  try {
    await writeFile(fakeAgy.scenarioPath, JSON.stringify({ advertiseAutoMode, steps: [
      { type: 'update', update: { sessionUpdate: 'current_mode_update', currentModeId: update } },
    ] }))
    const status = await worker.execute({
      usage: { role: 'worker', origin: 'primary_worker' }, sessionId: 'product', text: 'run', signal: new AbortController().signal,
      scopedReport: { cwd, reportScope: 'report' }, onUpdate() {}, async onPermission() { return { outcome: 'cancelled' } },
    })
    expect(status).toBe(expected)
    const frames = (await readFile(wireLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(JSON.parse(line).line))
    expect(frames.find((frame) => frame.method === 'session/set_mode')?.params.modeId).toBe(advertiseAutoMode ? 'auto' : 'accept-edits')
  } finally {
    await worker.close()
    await rm(cwd, { recursive: true, force: true })
  }
})
