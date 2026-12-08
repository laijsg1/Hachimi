import { randomUUID } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parsePrompt } from '../../fake-agy/src/scenario.ts'
import { createIsolation, startIsolatedProcess } from '../src/isolated-process.ts'
import { fixtureTool, serveProbeMcp } from '../src/session-cache-mcp.ts'
import { connectProbeRpc, messageText } from '../src/session-cache-rpc.ts'
import { initialize, promptRequest, sessionParams } from '../src/session-cache-runtime.ts'

it('selects all current append instructions in wire order across interleaved attachments', () => {
  const additions = [randomUUID(), randomUUID()]
  const tagged = (text: string, context: string) => ({ type: 'text', text, _meta: { 'hachimi/context': context } })
  const blocks = [tagged(randomUUID(), 'origin'), tagged(additions[0]!, 'append'), tagged(randomUUID(), 'reference'), tagged(additions[1]!, 'append')]
  expect(parsePrompt(blocks).text).toBe(additions.join('\n\n'))
})

async function fixture(steps: unknown[], variants: unknown[] = []) {
  const isolation = await createIsolation()
  const children: ReturnType<typeof connectProbeRpc>[] = []
  const start = () => {
    const rpc = connectProbeRpc(startIsolatedProcess(isolation.executable, ['acp', '--sandbox'], {
      cwd: isolation.workspace, pipeInput: true, env: {
        ...isolation.environment, FAKE_AGY_GATE_DIR: isolation.gateDir, FAKE_AGY_SCENARIO_JSON: JSON.stringify({ steps, variants }),
      },
    }))
    children.push(rpc)
    return rpc
  }
  return {
    start, cwd: isolation.workspace, gates: isolation.gateDir,
    state: join(isolation.environment.HOME, '.fake-agy', 'sessions'),
    async close() {
      await Promise.allSettled(children.map((child) => child.close()))
      await isolation.cleanup()
    },
  }
}

const recordCall = (expect: string) => ({ type: 'mcp_call', server: 'recovery', name: 'read_receipt', expect })

it.each(['session/load', 'session/resume'] as const)('%s restores a closed process and mounts only the supplied MCP', async (method) => {
  const marker = randomUUID()
  const firstAnswer = randomUUID()
  const f = await fixture([], [
    { startsWith: marker, steps: [recordCall(JSON.stringify(firstAnswer))] },
    { startsWith: 'recall previous', steps: [{ type: 'recall_user_message' }, recordCall(JSON.stringify(firstAnswer))] },
  ])
  const mcp = await serveProbeMcp({ tools: () => [fixtureTool('read_receipt')], call: () => firstAnswer })
  try {
    const source = f.start()
    expect(await initialize(source)).toMatchObject({ agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } })
    const old = mcp.mount('recovery', 'old')
    const oldBearer = old.headers[0]!.value
    const { sessionId } = await source.request('session/new', sessionParams(f.cwd, [old]))
    expect(typeof sessionId).toBe('string')
    expect(await promptRequest(source, String(sessionId), marker + '\n' + oldBearer)).toMatchObject({ stopReason: 'end_turn' })
    const snapshot = await readFile(join(f.state, String(sessionId) + '.json'), 'utf8')
    expect(snapshot).toContain(marker)
    expect(snapshot).not.toContain(oldBearer.split(' ')[1])
    expect(snapshot).not.toContain(mcp.url)
    expect(await source.close()).toMatchObject({ code: 0 })

    const target = f.start()
    expect(target.pid).not.toBe(source.pid)
    await initialize(target)
    const created = await target.request('session/new', sessionParams(f.cwd))
    expect(created.sessionId).not.toBe(sessionId)
    const current = mcp.mount('recovery', 'current')
    const params = { ...sessionParams(f.cwd, [current]), sessionId }
    await expect(target.request(method, { ...params, sessionId: randomUUID() })).rejects.toMatchObject({ code: -32002 })
    await expect(target.request(method, { ...params, cwd: f.gates })).rejects.toMatchObject({ code: -32602 })
    const offset = target.updates.length
    await target.request(method, params)
    const replay = target.updates.slice(offset).filter(({ sessionId: id }) => id === sessionId).map(({ update }) => update)
    expect(messageText(replay, 'user_message_chunk')).toBe(method === 'session/load' ? marker + '\n[redacted]' : '')
    expect(messageText(replay)).toBe(method === 'session/load' ? JSON.stringify(firstAnswer) : '')
    const start = target.updates.length
    expect(await promptRequest(target, String(sessionId), 'recall previous')).toMatchObject({ stopReason: 'end_turn' })
    expect(messageText(target.updates.slice(start).map(({ update }) => update))).toContain(marker)
    expect(mcp.events.filter(({ method }) => method === 'tools/call').map(({ client }) => client)).toEqual(['old', 'current'])
    expect(await readdir(f.state)).toHaveLength(2)
  } finally { await f.close(); await mcp.close() }
}, 15_000)

it.each([false, true])('continues after cancel only after the old prompt settles (stuck=%s)', async (stuckCancel) => {
  const marker = randomUUID()
  const forbidden = randomUUID()
  const f = await fixture([{ type: 'recall_user_message' }], [
    { startsWith: 'interrupt ', stuckCancel, steps: [
      { type: 'gate', name: 'in-flight' },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: forbidden } } },
    ] },
  ])
  try {
    const rpc = f.start()
    await initialize(rpc)
    const { sessionId: id } = await rpc.request('session/new', sessionParams(f.cwd))
    const sessionId = String(id)
    const interrupted = promptRequest(rpc, sessionId, 'interrupt ' + marker)
    let settled = false
    void interrupted.then(() => { settled = true }, () => { settled = true })
    await expect.poll(async () => (await readdir(f.gates)).includes('in-flight.reached')).toBe(true)
    rpc.notify('session/cancel', { sessionId })
    if (stuckCancel) {
      await expect(promptRequest(rpc, sessionId, 'too soon')).rejects.toMatchObject({ code: -32000 })
      await expect(rpc.request('session/resume', { ...sessionParams(f.cwd), sessionId })).rejects.toMatchObject({ code: -32000 })
      expect(settled).toBe(false)
      expect(await rpc.kill()).toMatchObject({ signal: 'SIGKILL' })
      await expect(interrupted).rejects.toThrow('ACP process exited')
      return
    }
    expect(await interrupted).toEqual({ stopReason: 'cancelled' })
    await writeFile(join(f.gates, 'in-flight.release'), '')
    expect(await promptRequest(rpc, sessionId, 'continue now')).toEqual({ stopReason: 'end_turn' })
    const reply = messageText(rpc.updates.map(({ update }) => update))
    expect(reply).toBe('interrupt ' + marker)
    expect(reply).not.toContain(forbidden)
  } finally { await f.close() }
}, 15_000)

it.each([false, true])('drops prior facts from the persisted session after successful /compact (custom=%s)', async custom => {
  const fact = randomUUID()
  const f = await fixture([], [
    { startsWith: '/compact interrupted', stopReason: 'cancelled', steps: [] },
    ...(custom ? [{ startsWith: '/compact', steps: [] }] : []),
  ])
  try {
    const rpc = f.start()
    await initialize(rpc)
    const { sessionId } = await rpc.request('session/new', sessionParams(f.cwd))
    const prompt = (text: string) => promptRequest(rpc, String(sessionId), text)
    expect(await rpc.request('session/prompt', { sessionId, prompt: [
      { type: 'text', text: '<user_fact data_only="true">' + fact + '</user_fact>', _meta: { 'hachimi/context': 'memory:preference' } },
      { type: 'text', text: 'initial request', _meta: { 'hachimi/context': 'origin' } },
    ] })).toMatchObject({ stopReason: 'end_turn' })
    const stored = () => readFile(join(f.state, String(sessionId) + '.json'), 'utf8')
    expect(await stored()).toContain(fact)
    expect(await prompt('/compact interrupted')).toMatchObject({ stopReason: 'cancelled' })
    expect(await stored()).toContain(fact)
    expect(await prompt('/compact summarize')).toMatchObject({ stopReason: 'end_turn' })
    expect(await stored()).not.toContain(fact)
    await rpc.close()
    const restored = f.start()
    await initialize(restored)
    await restored.request('session/load', { ...sessionParams(f.cwd), sessionId })
    const replay = messageText(restored.updates.map(({ update }) => update), 'user_message_chunk')
    expect(replay).toContain('/compact')
    expect(replay).not.toContain(fact)
  } finally { await f.close() }
})
