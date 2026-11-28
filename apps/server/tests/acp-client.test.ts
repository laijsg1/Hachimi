import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { expect, it } from 'vitest'
import { connectAcpClient } from '../src/acp/acp-client.ts'

function acpFixture(meta: unknown) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const messages: { id: number; method: string; params: unknown }[] = []
  const lines = createInterface({ input: stdin })
  lines.on('line', (line) => {
    const message: typeof messages[number] = JSON.parse(line)
    messages.push(message)
    const result = message.method === 'initialize'
      ? { protocolVersion: 1, _meta: meta }
      : { sessionId: 'session-' + message.id, modes: { currentModeId: 'default' } }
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
