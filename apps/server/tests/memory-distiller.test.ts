import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { openDatabase } from '../src/db/database.ts'
import { commitPendingMemory, initializeMemory, workerMemoryAt, readMemory, readPendingMemory } from '../src/db/memory-items.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMemoryDistiller } from '../src/services/memory-distiller.ts'

const poll = { timeout: 3000, interval: 15 }
const fact = { op: 'upsert', category: 'ongoing_fact', factKey: 'stack', content: 'Node and pnpm' } as const

function setup(db: ReturnType<typeof openDatabase>) {
  const session = initializePrimary(db, 1)
  let index = 0
  return (text: string) => admitPrimaryMessage(db, session, { localId: String(++index), text }, {
    now: 2, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
}

async function withDistiller(db: ReturnType<typeof openDatabase>, infer: ModelTierChannel['infer'],
  run: (distiller: ReturnType<typeof createMemoryDistiller>, revisions: number[]) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-distiller-test-'))
  const events = createGatewayEvents()
  const revisions: number[] = []
  events.subscribe((frame) => { if (frame.type === 'memory.updated') revisions.push(frame.memory.revision) }, 'active', () => true, 2)
  const distiller = createMemoryDistiller(db, events, {
    vault: createVaultStore(dir, join(dir, 'missing')), channel: { infer }, shutdown: new AbortController().signal,
  })
  try { await run(distiller, revisions) }
  finally {
    await distiller.close()
    await rm(dir, { recursive: true, force: true })
  }
}

function promptData(prompt: string) {
  return JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { userText: string; activeItems?: Array<{ id: string }> }
}

it('consumes only explicitly enqueued original user text, including across restarts with old queue rows', async () => {
  using db = openDatabase(':memory:')
  const send = setup(db)
  send('好的')
  send('继续')
  send('')
  db.exec(`
    UPDATE messages SET text = 'FORGED_ASSISTANT' WHERE role = 'assistant';
    INSERT INTO memory_distillation (source_user_message_id) SELECT id FROM messages WHERE role = 'assistant';
    UPDATE turn_inputs SET instruction = 'FORGED_WORKER_BRIEF';
  `)
  const infer = vi.fn<ModelTierChannel['infer']>(async () => '{"decision":"skip"}')
  await withDistiller(db, infer, async (_, revisions) => {
    await expect.poll(() => readPendingMemory(db), poll).toBeUndefined()
    expect(infer.mock.calls.map(([tier, prompt, , usage, lane]) => [tier, promptData(prompt), usage.origin, lane])).toEqual([
      ['hydrogen', { userText: '好的', adjacentAssistantText: '' }, 'memory_triage', 'background'],
      ['hydrogen', { userText: '继续', adjacentAssistantText: 'FORGED_ASSISTANT' }, 'memory_triage', 'background'],
    ])
    expect(revisions).toEqual([])
    expect(readMemory(db)).toMatchObject({ revision: 1, items: [] })
  })
})

it('retries inference with a fresh snapshot after a concurrent forget and hides the forgotten fact at every revision', async () => {
  using db = openDatabase(':memory:')
  const send = setup(db)
  initializeMemory(db, { user: 'old fact' }, 1)
  const old = readMemory(db).items[0]!
  send('My project runs on Node and pnpm')
  const entered = Promise.withResolvers<void>()
  const first = Promise.withResolvers<string>()
  const snapshots: string[][] = []
  const infer = vi.fn<ModelTierChannel['infer']>(async (tier, prompt) => {
    if (tier === 'hydrogen') return '{"decision":"distill"}'
    snapshots.push(promptData(prompt).activeItems!.map(({ id }) => id))
    if (snapshots.length > 1) return JSON.stringify({ operations: [fact] })
    entered.resolve()
    return first.promise
  })
  await withDistiller(db, infer, async (_, revisions) => {
    await entered.promise
    expect(forgetMemoryItem(db, old.id, 3)?.revision).toBe(2)
    first.resolve(JSON.stringify({ operations: [{ ...fact, replacesId: old.id }] }))
    await expect.poll(() => readPendingMemory(db), poll).toBeUndefined()
    expect(snapshots).toEqual([[old.id], []])
    expect(revisions).toEqual([3])
    expect(workerMemoryAt(db, 1)).toEqual([])
    expect(workerMemoryAt(db, 2)).toEqual([])
    expect(readMemory(db).items[0]).toMatchObject({ content: fact.content })
  })
})

it('skips out-of-snapshot IDs without aborting valid facts, and commits a replay only once', () => {
  using db = openDatabase(':memory:')
  const send = setup(db)
  send('An enduring fact')
  const first = readPendingMemory(db)!
  expect(commitPendingMemory(db, first, [{ ...fact, replacesId: 'unknown' }], 3)).toEqual({ status: 'processed' })
  expect(readMemory(db)).toMatchObject({ revision: 1, items: [] })
  send('Second enduring fact')
  const next = readPendingMemory(db)!
  expect(commitPendingMemory(db, next, [fact, { op: 'forget', targetIds: ['unknown'] }], 4).status).toBe('processed')
  expect(commitPendingMemory(db, next, [fact], 5)).toEqual({ status: 'gone' })
  expect(readMemory(db)).toMatchObject({ revision: 2, items: [{ content: fact.content }] })
})

it.each([
  undefined,
  JSON.stringify({ operations: [fact, { ...fact, factKey: 'long', content: '🍵'.repeat(501) }] }),
  '{"operations":[],"extra":true}',
  '{"operations":[{"op":"upsert","factKey":"x","category":"preference","content":"not empty","extra":true}]}',
])('keeps the queue pending after an unavailable or invalid extraction and recovers on retry (%j)', async (invalid) => {
  using db = openDatabase(':memory:')
  setup(db)('An enduring fact')
  const rejected = Promise.withResolvers<void>()
  let attempts = 0
  const infer: ModelTierChannel['infer'] = async (tier) => {
    if (tier === 'hydrogen') return '{"decision":"distill"}'
    if (++attempts === 1) { rejected.resolve(); return invalid }
    return JSON.stringify({ operations: [fact] })
  }
  await withDistiller(db, infer, async (_, revisions) => {
    await rejected.promise
    expect(readPendingMemory(db)?.text).toBe('An enduring fact')
    expect(readMemory(db)).toMatchObject({ revision: 1, items: [] })
    await expect.poll(() => readPendingMemory(db), poll).toBeUndefined()
    expect(revisions).toEqual([2])
  })
})

it('leaves pending memory untouched when shutdown cancels an active inference', async () => {
  using db = openDatabase(':memory:')
  setup(db)('An enduring fact')
  const entered = Promise.withResolvers<void>()
  const infer: ModelTierChannel['infer'] = async (_tier, _prompt, signal) => {
    entered.resolve()
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    return '{"decision":"skip"}'
  }
  await withDistiller(db, infer, async (distiller, revisions) => {
    await entered.promise
    await distiller.close()
    expect(readPendingMemory(db)?.text).toBe('An enduring fact')
    expect(revisions).toEqual([])
  })
})

it('fails closed when a Vault exists but cannot be opened', async () => {
  using db = openDatabase(':memory:')
  setup(db)('An enduring fact')
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-locked-vault-'))
  await writeFile(join(dir, 'vault.enc'), 'locked')
  const vault = createVaultStore(dir, join(dir, 'missing'))
  const secrets = vi.spyOn(vault, 'withSecrets')
  const infer = vi.fn<ModelTierChannel['infer']>()
  const distiller = createMemoryDistiller(db, createGatewayEvents(), { vault, channel: { infer }, shutdown: new AbortController().signal })
  try {
    await expect.poll(() => secrets.mock.calls.length, poll).toBe(1)
    expect(infer).not.toHaveBeenCalled()
    expect(readPendingMemory(db)?.text).toBe('An enduring fact')
  } finally {
    await distiller.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('skips a message after 3 consecutive unavailable/error failures so subsequent messages are not head-of-line blocked', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    using db = openDatabase(':memory:')
    const send = setup(db)
    send('poison message')
    send('healthy message')
    let poisonAttempts = 0
    const infer = vi.fn<ModelTierChannel['infer']>(async (tier, prompt) => {
      const { userText } = promptData(prompt)
      if (userText === 'poison message') {
        poisonAttempts++
        return undefined
      }
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({ operations: [fact] })
    })
    await withDistiller(db, infer, async (_, revisions) => {
      for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(2000)
      await expect.poll(() => readPendingMemory(db), poll).toBeUndefined()
      expect(poisonAttempts).toBe(3)
      expect(revisions).toEqual([2])
      expect(readMemory(db).items[0]).toMatchObject({ content: fact.content })
    })
  } finally {
    vi.useRealTimers()
  }
})

it('leaves active items and revision unchanged on temporary-only skip or empty ops while preserving upsert, replacesId, and forget flows', async () => {
  using db = openDatabase(':memory:')
  const send = setup(db)
  send('I usually use a mechanical keyboard')
  let stage = 0
  const infer = vi.fn<ModelTierChannel['infer']>(async (tier, prompt) => {
    const { userText, activeItems } = promptData(prompt)
    if (userText === 'I usually use a mechanical keyboard') {
      return tier === 'hydrogen' ? '{"decision":"distill"}'
        : JSON.stringify({ operations: [{ op: 'upsert', category: 'preference', factKey: 'keyboard', content: 'Usually uses a mechanical keyboard' }] })
    }
    if (userText === 'Borrowing a membrane keyboard for this trip') return '{"decision":"skip"}'
    if (userText === 'Using a hotel desk just for tonight') {
      return tier === 'hydrogen' ? '{"decision":"distill"}' : '{"operations":[]}'
    }
    if (userText === 'Switched permanently to a split ergonomic keyboard') {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      stage = 1
      return JSON.stringify({
        operations: [{ op: 'upsert', category: 'preference', factKey: 'keyboard', content: 'Uses a split ergonomic keyboard', replacesId: activeItems![0]!.id }],
      })
    }
    if (tier === 'hydrogen') return '{"decision":"distill"}'
    stage = 2
    return JSON.stringify({ operations: [{ op: 'forget', targetIds: [activeItems![0]!.id] }] })
  })
  await withDistiller(db, infer, async (distiller, revisions) => {
    await expect.poll(() => readPendingMemory(db), poll).toBeUndefined()
    const initial = readMemory(db)
    expect(initial.revision).toBe(2)
    expect(initial.items).toHaveLength(1)
    const initialItem = initial.items[0]!

    send('Borrowing a membrane keyboard for this trip')
    send('Using a hotel desk just for tonight')
    distiller.wake()
    await expect.poll(() => readPendingMemory(db), poll).toBeUndefined()
    expect(revisions).toEqual([2])
    expect(readMemory(db)).toMatchObject({
      revision: 2,
      items: [{ id: initialItem.id, category: 'preference', factKey: 'keyboard', content: 'Usually uses a mechanical keyboard' }],
    })

    send('Switched permanently to a split ergonomic keyboard')
    distiller.wake()
    await expect.poll(() => stage, poll).toBe(1)
    await expect.poll(() => readPendingMemory(db), poll).toBeUndefined()
    const replaced = readMemory(db)
    expect(replaced.revision).toBe(3)
    expect(replaced.items[0]).toMatchObject({ category: 'preference', factKey: 'keyboard', content: 'Uses a split ergonomic keyboard' })
    expect(replaced.items[0]!.id).not.toBe(initialItem.id)

    send('Forget my keyboard preference')
    distiller.wake()
    await expect.poll(() => stage, poll).toBe(2)
    await expect.poll(() => readPendingMemory(db), poll).toBeUndefined()
    expect(revisions).toEqual([2, 3, 4])
    expect(readMemory(db)).toMatchObject({ revision: 4, items: [] })
  })
})

it('consumes a stale distillation once, preserving a concurrent replacement and applying its independent fact', () => {
  using db = openDatabase(':memory:')
  const send = setup(db)
  send('old preference')
  commitPendingMemory(db, readPendingMemory(db)!, [fact], 2)
  send('updated preferences')
  const pending = readPendingMemory(db)!
  commitMemoryEdits(db, [{ op: 'replace', bucket: 'memory', targets: [pending.items[0]!.id], content: 'newest' }],
    { snapshotRevision: pending.revision, now: 3, author: { kind: 'thread' }, redact: s => s })
  const result = commitPendingMemory(db, pending, [{ ...fact, content: 'stale' }, { ...fact, factKey: 'different', content: 'independent' }], 4)
  expect(result.memory?.items.map(f => f.content).sort()).toEqual(['independent', 'newest'])
  expect(readPendingMemory(db)).toBeUndefined()
})
