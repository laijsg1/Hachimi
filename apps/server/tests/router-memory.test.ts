import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { MemoryCategory } from '@hachimi/protocol'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { createRouterChannel } from '../src/services/router-channel.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { claimTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { inspectRouterQueue } from '../src/db/router-batches.ts'
import { updateRouterCompactedBinding } from '../src/db/router-context.ts'
import { finishRouterDecision, insertRouterDecision } from '../src/db/router-decisions.ts'
import { confirmRouterDelivery, prepareRouterDelivery, readRouterBinding, readRouterSession, restoreUnstartedRouter, startRouterDelivery } from '../src/db/router-sessions.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { routerSeedMemoryFullTextBytes } from '../src/router-seed-memory.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import type { VaultStore } from '../src/security/vault-store.ts'
import { projectRouterInput } from '../src/services/router-projection.ts'
import { routerPrompt, routerSessionPrompt } from '../src/services/router-prompt.ts'
import { createRouterTools } from '../src/services/router-tools.ts'
import { admitWorkerFixture } from './support/worker-admission.ts'

type Db = ReturnType<typeof openDatabase>
function addFact(db: Db, category: MemoryCategory, key: string, content: string, rev = 1) {
  const id = randomUUID()
  db.prepare(`INSERT INTO memory_items(id,category,fact_key,content,status,created_revision,created_at_ms,updated_at_ms)
    VALUES(?,?,?,?,'active',?,1,1)`).run(id, category, key, content, rev)
  return id
}

function fixture(db: Db, vault?: VaultStore) {
  const sessionId = initializePrimary(db, 1)
  const options = { now: 1000, runEpoch: randomUUID(), desktop: false, deterministic: false, maxPromptBytes: 1_000_000 }
  function next() {
    admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: randomUUID() }, options)
    const task = claimTask(db, sessionId, 'router', options.runEpoch, options.now + 2000)!
    insertRouterDecision(db, task, true, options.now)
    const snapshot = readTaskContext(db, task)
    const input = projectRouterInput(db, task, snapshot, readRouterSession(db, sessionId), options.now, vault)
    const blocks = (seed: boolean) => routerSessionPrompt({ snapshot, material: input.material(seed),
      sessionId, seed, controlTargets: [], recall: true })
    const claim = () => prepareRouterDelivery(db, task, { account: 'owner', credential: 'cred', backend: 'local', cwd: '/tmp', digest: 'policy', mcp: 'coord' },
      input.members, input.target, readRouterBinding(db, sessionId))!
    function commit(beforeSettlement?: (lease: ReturnType<typeof claim>) => void) {
      const lease = claim()
      const setup = { sessionId: 'coord', providerVersion: '1', model: 'neon', thought: 'medium', processId: 'proc' }
      expect(startRouterDelivery(db, lease, setup)).toBe(true)
      expect(confirmRouterDelivery(db, lease, { processId: 'proc', processGeneration: 1, modelCallMs: options.now, contextTokens: 1200 })).toBe(true)
      beforeSettlement?.(lease)
      finishRouterDecision(db, task, options.now, { status: 'completed', fallback: false, timedOut: false, text: 'ok' })
      return lease
    }
    return { task, snapshot, input, blocks, claim, commit }
  }
  return { sessionId, options, next }
}

it('folds only the committed router turn into its projection and retains unrelated same-turn updates', async () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const first = h.next()
  const lease = first.claim()
  const proof = { processId: 'proc', processGeneration: 1, modelCallMs: h.options.now, contextTokens: 100 }
  startRouterDelivery(db, lease, { ...proof, sessionId: 'coord', providerVersion: '1', model: 'neon', thought: null })
  const edits = (content: string) => [{ op: 'add' as const, bucket: 'user' as const, content }]
  const opts = { snapshotRevision: first.task.memoryRevision, now: 2, redact: (s: string) => s }
  commitMemoryEdits(db, edits('my write'), { ...opts, author: { kind: 'router', scope: lease.homeScope, turnId: first.task.id, toolCallId: 'self' } })
  commitMemoryEdits(db, edits('external write'), { ...opts, author: { kind: 'reviewer' } })
  expect(readRouterSession(db, h.sessionId).projection?.memory).toBeUndefined()
  expect(confirmRouterDelivery(db, lease, proof)).toBe(true)
  finishRouterDecision(db, first.task, h.options.now, { status: 'completed', fallback: false, timedOut: false, text: 'ok' })
  expect(Object.keys(readRouterSession(db, h.sessionId).projection!.memory)).toEqual(['u1'])
  const next = h.next()
  const updates = (await next.blocks(false)).filter(b => b._meta?.['hachimi/context'] === 'memory-update')
  expect(JSON.stringify(updates)).toContain('+ [u2] external write')
  expect(JSON.stringify(updates)).not.toContain('my write')
})

it('marks cumulative memory tail bytes only after committed warm deliveries and resets on reseed', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const first = h.next()
  first.input.material(true)
  first.commit()
  for (let i = 0; i < 6; i++) {
    commitMemoryEdits(db, [{ op: i ? 'replace' : 'add', bucket: 'user', targets: i ? ['u' + i] : [],
      content: '新'.repeat(420) + i }], { snapshotRevision: i + 1, now: 2, redact: s => s, author: { kind: 'reviewer' } })
    const next = h.next()
    next.input.material(false)
    next.commit()
  }
  const projection = readRouterSession(db, h.sessionId).projection!
  expect(projection.memoryTailBytes).toBeGreaterThan(5632)
  expect(projection.memoryTailOverBudget).toBe(true)
  expect(readRouterBinding(db, h.sessionId)!.status).toBe('ready')
  const again = h.next()
  again.input.material(true)
  expect(again.input.target.projection.memoryTailBytes).toBe(0)
})

it.each([2, 20])('budgets %i UTF-8 memories identically on session seeds and stateless turns', async (count) => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const categories = ['response_style', 'user_profile', 'preference', 'ongoing_fact'] as const
  // 1024 UTF-8 bytes per fact. Insert in reverse key order, interleaving categories.
  const facts = Array.from({ length: count }, (_, i) => ({
    category: categories[i % 4]!, factKey: 'key-' + String(count - i).padStart(2, '0'),
    content: String.fromCodePoint(0x1f600 + i).repeat(256),
  }))
  for (const f of facts) addFact(db, f.category, f.factKey, f.content)
  const turn = h.next()
  const { memory, memoryIndex } = turn.input.material(true)
  const sorted = categories.flatMap((category) => facts.filter((f) => f.category === category).reverse())
  const cutoff = Math.floor(routerSeedMemoryFullTextBytes / (1024 + Buffer.byteLength('- [u1] \n')))
  expect(memory).toMatchObject(sorted.slice(0, cutoff))
  expect(memoryIndex).toEqual(sorted.slice(cutoff).map(({ category, factKey }) => ({ category, factKey })))
  expect(Object.keys(turn.input.target.projection.memory)).toHaveLength(count)
  for (const blocks of [await turn.blocks(true), await routerPrompt(turn.snapshot, undefined, [], 'origin', true)]) {
    const text = JSON.stringify(blocks)
    for (const f of memory) expect(text).toContain(f.content)
    for (const f of sorted.slice(cutoff)) {
      expect(text).toContain(f.factKey)
      expect(text).not.toContain(f.content)
    }
    expect(blocks.filter((b) => b._meta?.['hachimi/context'] === 'memory-index')).toHaveLength(Number(count > cutoff))
  }
  turn.commit()
  expect(h.next().input.material(false)).toMatchObject({ memory: [], memoryIndex: [] })
})

it('admits a pair of origins whose cold prompt fits once overflow memory is indexed', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  for (let n = 0; n < 32; n++) addFact(db, 'preference', randomUUID(), '字'.repeat(500))
  for (let i = 0; i < 2; i++) {
    const result = admitPrimaryMessage(db, h.sessionId, { localId: randomUUID(), text: randomUUID() }, { ...h.options, maxPromptBytes: 175_000 })
    expect(result.result).toBe('created')
  }
  expect(inspectRouterQueue(db, h.sessionId, h.options.now + 2000)?.members).toHaveLength(2)
})

it('reads paged memory at the task revision and denies forgotten predecessors and stale grants', async () => {
  using db = openDatabase(':memory:')
  const dir = await mkdtemp(join(tmpdir(), 'router-memory-readback-'))
  try {
    const keys = join(dir, 'keys.json')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const vault = createVaultStore(dir, keys)
    const lockedVault = createVaultStore(dir, join(dir, 'missing-keys.json'))
    const h = fixture(db, vault)
    const key = randomUUID()
    const before = '<tag>' + '界'.repeat(490)
    const first = addFact(db, 'preference', key, before)
    const longKey = randomUUID().repeat(5)
    addFact(db, 'user_profile', longKey, 'long key fact')
    const turn = h.next()
    const abort = new AbortController()
    const { tool: noVaultTool } = createRouterTools(db, turn.task, { maxSettledOrder: 0, signal: abort.signal, opening: () => '', onMutation() {} })
    expect(await noVaultTool({ name: 'recall_context', callId: randomUUID(), input: { category: 'preference', factKey: key } }))
      .toEqual({ error: '来源不在本轮授权范围内或已变更' })
    const { tool: lockedTool } = createRouterTools(db, turn.task, { maxSettledOrder: 0, vault: lockedVault, signal: abort.signal, opening: () => '', onMutation() {} })
    expect(await lockedTool({ name: 'recall_context', callId: randomUUID(), input: { category: 'preference', factKey: key } }))
      .toEqual({ error: '来源不在本轮授权范围内或已变更' })
    const { tool } = createRouterTools(db, turn.task, { maxSettledOrder: 0, vault, signal: abort.signal, opening: () => '', onMutation() {} })
    expect(await tool({ name: 'recall_context', callId: randomUUID(), input: { category: 'user_profile', factKey: longKey } }))
      .toMatchObject({ dataOnly: true, text: expect.stringContaining('long key fact') })
    const pointer = { kind: 'memory', category: 'preference', factKey: key }
    const read = (p = pointer, cursor = 0) => tool({ name: 'recall_context', callId: randomUUID(), input: { pointer: p, cursor } })
    db.prepare("UPDATE memory_items SET status='superseded',retired_revision=2 WHERE id=?").run(first)
    const replacement = addFact(db, 'preference', key, 'later revision', 2)
    db.prepare('UPDATE memory_items SET superseded_by_id=? WHERE id=?').run(replacement, first)
    const page = await read() as { nextCursor: number; text: string }
    expect(page).toMatchObject({ dataOnly: true, pointer, cursor: 0, text: expect.stringContaining('&lt;tag&gt;') })
    expect(page.text).not.toContain('later revision')
    expect(page.nextCursor).toBeGreaterThan(0)
    expect(await read(pointer, page.nextCursor)).toMatchObject({ dataOnly: true, nextCursor: null, text: expect.stringContaining('界') })
    expect(await read({ ...pointer, category: 'ongoing_fact' })).toEqual({ error: '来源不在本轮授权范围内或已变更' })
    db.prepare("UPDATE memory_items SET status='forgotten',retired_revision=3 WHERE id=?").run(replacement)
    expect(await read()).toEqual({ error: '来源不在本轮授权范围内或已变更' })
    abort.abort()
    expect(await read()).toHaveProperty('error')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('preserves a compact receipt arriving between ACP confirmation and business settlement', () => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const admission = admitWorkerFixture(db, h.sessionId, { localId: randomUUID(), text: 'ongoing' }, h.options)
  if (admission.result !== 'created' || !admission.worker) throw new Error('worker setup failed')
  addFact(db, 'response_style', 'style', 'concise')
  h.next().commit((lease) => updateRouterCompactedBinding(db, lease.homeScope, h.sessionId, lease.fence, 100, 2000))
  const next = h.next()
  expect(next.input.material(false)).toMatchObject({ tasks: [{ id: admission.worker.id }], memory: [{ category: 'response_style', factKey: 'style', content: 'concise' }],
    memoryIndex: [] })
  next.commit()
  expect(h.next().input.material(false)).toMatchObject({ tasks: [], memory: [], memoryIndex: [] })
})

it('refreshes the compacted directory, radar and full memory once, only on a committed turn', async () => {
  using db = openDatabase(':memory:')
  const dir = await mkdtemp(join(tmpdir(), 'router-memory-'))
  try {
    const keys = join(dir, 'keys.json')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const h = fixture(db, createVaultStore(dir, keys))
    const current = () => readRouterSession(db, h.sessionId)
    const admission = admitWorkerFixture(db, h.sessionId, { localId: randomUUID(), text: 'background' }, h.options)
    if (admission.result !== 'created' || !admission.worker) throw new Error('worker setup failed')
    const worker = admission.worker
    const thread = transaction(db, () => createTaskThreadInTransaction(db, h.sessionId,
      { localId: randomUUID(), text: 'engineering' }, h.options, { key: randomUUID() }))
    if (thread.result !== 'created') throw new Error('thread setup failed')
    db.exec(`INSERT INTO ambient_source_grants(id,connector_kind,account_id,connected_account_id,label,granted_read_tools,
      tool_versions_json,allowed_scope_json,scope_hint,grant_generation,scope_started_at_ms,interval_ms,enabled,last_status,created_at_ms,updated_at_ms)
      VALUES('grant','composio','a','b','label','[]','{}','{}','scope',1,1,900000,1,'ready',1,1);
      INSERT INTO watch_items(id,source_grant_id,source_object_id,source_object_version,grant_generation,kind,title,user_context_anchor,
        entity_kind,entity_id,query_template,resolved_public_query,approval_status,check_interval_ms,next_check_at_ms,status,
        expires_at_ms,created_at_ms,updated_at_ms,last_evidence_at_ms) VALUES('watch','grant','obj','v1',1,'event_prep','radar title',
        '["anchor"]','github_repo','repo','github_latest_release','release','approved',1800000,2,'watching',999999,1,1,1)`)
    addFact(db, 'response_style', 'style', 'unchanged content')
    const changed = addFact(db, 'preference', 'pref', 'old content')
    const first = h.next().commit()
    const previous = current()
    updateRouterCompactedBinding(db, first.homeScope, h.sessionId, first.fence + 8, 100, 2000)
    expect(current()).toEqual(previous)
    updateRouterCompactedBinding(db, first.homeScope, h.sessionId, first.fence, 100, 2000)
    const pending = current()
    expect(pending).toEqual({ ...previous, projection: { ...previous.projection, memory: {}, tasks: {}, ambient: {}, memoryIndexPending: true } })
    expect(pending.projection?.radar).toHaveProperty('watch')
    db.prepare("UPDATE memory_items SET status='superseded',retired_revision=2 WHERE id=?").run(changed)
    addFact(db, 'preference', 'pref', 'changed content', 2)
    addFact(db, 'user_profile', 'profile', 'added content', 2)
    saveState(db, 'memory_revision', '2')
    const second = h.next()
    const binding = readRouterBinding(db, h.sessionId)!
    expect(restoreUnstartedRouter(db, second.claim(), binding)).toBe(true)
    expect(current()).toEqual(pending)
    const blocks = await second.blocks(false)
    const block = (label: string) => JSON.stringify(blocks.filter((b) => b._meta?.['hachimi/context'] === label))
    expect(block('workers')).toContain(worker.id)
    expect(block('task-threads')).toContain(thread.taskThread.sessionId)
    expect(block('ambient-radar')).toContain('radar title')
    expect(block('memory-index')).toBe('[]')
    expect(block('memory')).toContain('unchanged content')
    expect(block('memory')).toContain('changed content')
    expect(block('memory')).toContain('added content')
    expect(second.input.material(false)).toMatchObject({ background: [], settled: [] })
    second.commit()
    expect(current().projection?.memoryIndexPending).toBeUndefined()
    expect(h.next().input.material(false)).toMatchObject({ tasks: [], ambient: { entries: [], removed: [] }, memory: [], memoryIndex: [] })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it.each(['setup', 'settlement'])('fences external forget at stateless Router %s', async stage => {
  using db = openDatabase(':memory:')
  const h = fixture(db)
  const secret = randomUUID()
  const item = addFact(db, 'preference', randomUUID(), secret)
  const { task } = h.next()
  let invoked = false
  const channel = createRouterChannel(db, async ({ context }) => {
    expect(JSON.stringify(context?.blocks)).toContain(secret)
    invoked = true
    return 'completed'
  }, { continueSession: async () => 'stateless' })
  const status = await channel.execute(task, readTurnInput(db, task.id), new AbortController().signal, undefined, {
    startExecution() {
      if (stage === 'setup') forgetMemoryItem(db, item, 2500)
      return 5000
    },
    text() {}, opening: () => '', onMutation() {}, disconnected() {},
  })
  expect(invoked).toBe(stage === 'settlement')
  expect(status).toBe(stage === 'setup' ? 'interrupted_unknown' : 'completed')
  if (stage === 'settlement') forgetMemoryItem(db, item, 3000)
  const result = finishRouterDecision(db, task, 3001, { status: 'completed', fallback: true, timedOut: false, text: secret })
  expect(result?.settlement?.task.executionStatus).toBe('interrupted_unknown')
  expect(db.prepare("SELECT count(*) AS n FROM messages WHERE role='assistant' AND text=?").get(secret)?.n).toBe(0)
})
