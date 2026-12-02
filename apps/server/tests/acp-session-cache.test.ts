import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { expect, it } from 'vitest'
import { connectAcpClient } from '../src/acp/acp-client.ts'

const model = (currentValue: string) => ({
  id: 'model', name: 'Model', type: 'select', category: 'model', currentValue,
  options: ['neon', 'hydrogen'].map((value) => ({ name: value, value })),
})
const thought = (currentValue: string) => ({
  id: 'effort', name: 'Thought', type: 'select', category: 'thought_level', currentValue,
  options: ['low', 'medium'].map((value) => ({ name: value, value })),
})

function fixture({ capabilities = true, rejectThought = false } = {}) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const id = randomUUID()
  const text = randomUUID()
  const permissions: unknown[] = []
  const effects: string[] = []
  const calls: string[] = []
  let selectedModel = 'neon'
  const client = connectAcpClient({ stdin, stdout }, {
    onUpdate() { effects.push('ui') },
    onMode() { effects.push('mode') },
    onToolUpdate() { effects.push('tool') },
    onWireUsage() { effects.push('usage') },
    async onPermission() { effects.push('permission'); return { outcome: 'cancelled' } },
  })
  const remote = createInterface({ input: stdin })
  const send = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const update = (frame: object) => send({ method: 'session/update', params: { sessionId: id, update: frame } })
  remote.on('line', (line) => {
    const frame = JSON.parse(line) as { id: string | number; method?: string; params?: { configId: string; value: string }; result?: unknown }
    const reply = (result: object) => send({ id: frame.id, result })
    if (!frame.method) { permissions.push(frame.result); return }
    calls.push(frame.method)
    if (frame.method === 'initialize') reply({ protocolVersion: 1,
      agentCapabilities: capabilities ? { loadSession: true, sessionCapabilities: { resume: {} } } : {},
    })
    if (frame.method === 'session/load' || frame.method === 'session/resume') {
      if (frame.method === 'session/load') {
        update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } })
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
        update({ sessionUpdate: 'tool_call', kind: 'edit', toolCallId: 'old', status: 'in_progress' })
        update({ sessionUpdate: 'usage_update', usage: { inputTokens: 99 } })
        update({ sessionUpdate: 'hachimi_router_tool', name: 'dispatch_worker', callId: 'old', input: {} })
        send({ id: 'old-permission', method: 'session/request_permission', params: {
          sessionId: id, toolCall: { toolCallId: 'old', kind: 'edit' }, options: [],
        } })
      }
      reply({ modes: { currentModeId: 'accept-edits' }, configOptions: [model('neon'), thought('low')] })
    }
    if (frame.method === 'session/set_config_option') {
      if (frame.params?.configId === 'model') selectedModel = frame.params.value
      const level = !rejectThought && frame.params?.configId === 'effort' ? frame.params.value : 'low'
      reply({ configOptions: [model(selectedModel), thought(level)] })
    }
    if (frame.method === 'session/prompt') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live' } })
      reply({ stopReason: 'end_turn' })
    }
  })
  return { client, id, calls, effects, text, permissions, close() { client.close(); remote.close() } }
}

it('replays only historical text, cancels old permissions, and explicitly reconfirms model and thought', async () => {
  const rpc = fixture()
  const sink: unknown[] = []
  try {
    await rpc.client.initialize()
    const loaded = await rpc.client.loadSession(rpc.id, '/tmp', { model: 'hydrogen', thoughtLevel: 'medium', requireMode: true }, (event) => {
      sink.push(event)
    })
    expect(sink).toEqual(['user', 'assistant'].map((role) => ({ sessionId: rpc.id, role, text: rpc.text })))
    expect(rpc.effects).toEqual([])
    expect(rpc.permissions).toEqual([{ outcome: { outcome: 'cancelled' } }])
    expect(loaded).toMatchObject({ sessionId: rpc.id, initial: { model: 'neon' }, model: 'hydrogen', thoughtLevel: 'medium' })
    expect(rpc.client.promptPath(rpc.id)).toBe('load')
    await rpc.client.prompt(rpc.id, [{ type: 'text', text: 'live' }])
    expect(rpc.client.promptPath(rpc.id)).toBe('hot')
    expect(rpc.effects).toEqual(['ui'])
  } finally { rpc.close() }
})

it('rejects unsupported restore without sending it and rejects a mismatched thought confirmation before prompt', async () => {
  const no = fixture({ capabilities: false })
  const bad = fixture({ rejectThought: true })
  try {
    await no.client.initialize()
    await expect(no.client.resumeSession(no.id, '/tmp')).rejects.toThrow('unavailable')
    await expect(no.client.loadSession(no.id, '/tmp')).rejects.toThrow('unavailable')
    expect(no.calls).toEqual(['initialize'])
    await bad.client.initialize()
    await expect(bad.client.resumeSession(bad.id, '/tmp', { model: 'hydrogen', thoughtLevel: 'medium' })).rejects.toThrow('thought_level')
    await expect(bad.client.prompt(bad.id, [])).rejects.toThrow('not usable')
    expect(bad.calls).not.toContain('session/prompt')
  } finally { no.close(); bad.close() }
})
