import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 8000 }

it.each(['direct', 'worker', 'restart'] as const)('runs one real ACP coordination attempt for a three-message batch (%s)', async (path) => {
  const gateway = await workbenchFixture()
  try {
    const wire = join(gateway.isolation.root, 'wire.jsonl')
    const lead = 'Lead turn ' + randomUUID()
    const input = ['Start batch ' + randomUUID(), 'then read  ' + randomUUID() + '\n', '最后保留此处空格  ']
    const answer = 'Combined result ' + randomUUID()
    const steps = path === 'worker' ? [
      chunk('Unpersisted Router opening'),
      { type: 'coord_call', name: 'dispatch_worker', callId: 'combined',
        input: { dispatchKey: 'combined', title: 'Compile the batch', instruction: 'Combine the three requested inputs' } },
    ] : [chunk(answer)]
    await gateway.start({ usage: true, steps: [], variants: [
      { channel: 'router', startsWith: lead, steps: [gate('batch-lead'), chunk('Lead done')] },
      { channel: 'router', startsWith: input[0], steps: [gate('batch-coord'), ...steps] },
      { channel: 'worker', startsWith: input[0], steps: [gate('batch-worker'), chunk(answer)] },
    ] }, { routerEnabled: true, fakeWireLog: wire })

    const leadSent = await gateway.send('batch-lead', lead)
    await expect.poll(() => gateway.reached('batch-lead'), poll).toBe(true)

    const acceptedAt: number[] = []
    const messages = []
    for (const [index, text] of input.entries()) {
      messages.push(await gateway.send('batch-' + index, text))
      acceptedAt.push(Date.now())
    }
    const [first, , last] = messages
    const { sessionId } = last!.turn
    const admittedAt = first!.message.createdAtMs
    expect(messages.every(({ turn }) => turn.executionStatus === 'queued')).toBe(true)
    expect(last!.message.createdAtMs - admittedAt).toBeLessThanOrEqual(1000)
    await gateway.release('batch-lead')
    await expect.poll(() => gateway.reached('batch-coord'), poll).toBe(true)
    using db = openDatabase(gateway.isolation.database)
    const coord = () => db.prepare(`
      SELECT turn_id, turn_generation, started_at_ms FROM usage_attempts
      WHERE product_session_id = ? AND origin='router_coord' AND turn_id <> ?
    `).all(sessionId, leadSent.turn.id)
    expect(coord()).toEqual([{ turn_id: last!.turn.id, turn_generation: 1, started_at_ms: expect.any(Number) }])
    const startedAt = Number(coord()[0]?.started_at_ms)
    expect(startedAt - admittedAt).toBeGreaterThanOrEqual(1001)
    const claimedAt = db.prepare('SELECT started_at_ms FROM turns WHERE id = ?').get(last!.turn.id)?.started_at_ms
    expect(Number(claimedAt) - admittedAt).toBeGreaterThanOrEqual(1001)
    expect(db.prepare('SELECT message_id, seq FROM router_batch_members WHERE leader_id = ? ORDER BY seq').all(last!.turn.id))
      .toEqual(messages.map(({ message }) => ({ message_id: message.id, seq: message.seq })))
    expect(db.prepare('SELECT count(*) AS count FROM archived_exchanges WHERE user_message_id <> ?').get(leadSent.message.id)?.count).toBe(0)
    const collected = async () => (await readFile(wire, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
      .filter(({ direction }) => direction === 'in').map(({ line }) => JSON.parse(line))
      .filter(({ method }) => method === 'session/prompt')
    const origins = (frame: { params: { prompt: { text?: string; _meta?: Record<string, unknown> }[] } }) => frame.params.prompt
      .filter((block) => typeof block._meta?.messageId === 'string' && block._meta.messageId !== leadSent.message.id)
    const expectedOrigins = messages.map(({ message }) => ({ text: message.text,
      _meta: { 'hachimi/context': 'origin', messageId: message.id, seq: message.seq } }))
    expect((await collected()).map(origins).filter((blocks) => blocks.length)).toEqual([expectedOrigins.map((value) => ({ type: 'text', ...value }))])

    if (path === 'restart') {
      await gateway.stop('SIGKILL')
      await gateway.start(undefined, { routerEnabled: true, fakeWireLog: wire })
    } else await gateway.release('batch-coord')
    if (path === 'worker') {
      await expect.poll(() => gateway.reached('batch-worker'), poll).toBe(true)
      expect((await gateway.bootstrap()).tailMessages.filter(({ id, text }) => id !== leadSent.message.id && text !== 'Lead done').map(({ role }) => role)).toEqual(['user', 'user', 'user'])
      expect(db.prepare('SELECT count(*) AS count FROM archived_exchanges WHERE user_message_id <> ?').get(leadSent.message.id)?.count).toBe(0)
      expect((await collected()).map(origins).filter((blocks) => blocks.length)).toEqual(
        [expectedOrigins, expectedOrigins].map((items) => items.map((value) => ({ type: 'text', ...value }))))
      await gateway.release('batch-worker')
    }
    await expect.poll(async () => (await gateway.bootstrap()).tailMessages.length, poll).toBe(6)
    const finale = (await gateway.bootstrap()).tailMessages.at(-1)!
    expect(finale).toMatchObject(path === 'restart'
      ? { role: 'system', text: expect.stringContaining('协调中断') }
      : { role: 'assistant', text: answer })
    if (path === 'worker') expect(finale.kind).toBe('worker_result')
    expect(coord()).toHaveLength(1)
    expect(db.prepare('SELECT prompt_started, reply_id FROM router_batches WHERE leader_id = ?').get(last!.turn.id))
      .toEqual({ prompt_started: 1, reply_id: finale.id })
    expect(db.prepare('SELECT user_message_id, settled_seq FROM archived_exchanges WHERE user_message_id <> ? ORDER BY user_seq').all(leadSent.message.id))
      .toEqual(messages.map(({ message }) => ({ user_message_id: message.id, settled_seq: finale.seq })))
    expect(db.prepare('SELECT count(*) AS count FROM delivery_outbox').get()?.count).toBe(1 + Number(path !== 'restart'))
    const repeated = await gateway.send('batch-0', input[0])
    expect(repeated).toMatchObject({ message: { id: first!.message.id }, turn: { executionStatus: 'completed' } })
    console.info('batch receipt', JSON.stringify({ path, sessionId, leaderId: last!.turn.id, generation: 1,
      admittedAt, acceptedAt, eligibleAt: admittedAt + 1001, claimedAt, startedAt, visibleAt: finale.createdAtMs, attempts: coord().length }))
  } finally { await gateway.close() }
}, 20_000)
