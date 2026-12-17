import { strict as assert } from 'node:assert'
import { randomBytes, randomUUID } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DispatchCase, ExtractCase } from '../../contracts/targets.ts'
import type { Telemetry } from '../../contracts/types.ts'
import { exportJudgePack } from '../../core/judge.ts'
import { assertPrivateSafe, privacyIssues } from '../../core/privacy.ts'
import { makeRun, putJSON, storageRoot } from '../../core/storage.ts'
import { createAgyRuntime } from './agy-runtime.ts'
import type { AgyRuntime } from './agy-runtime.ts'
import { extract } from './ambient-adapter.ts'
import { banditLedger } from './bandit.ts'
import { candidateArms, pinnedProbe } from './pareto-adapter.ts'
import { runRouter } from './router-adapter.ts'
import { attemptUsage, inspectUsageNotification, usageCoverage } from './usage.ts'

function provenance(family: string) {
  return { kind: 'original' as const, source: 'Hachimi synthetic smoke', adaptation: 'Dynamic evidence', family }
}

export function checkUsageDecoding() {
  const frame = (fields: Record<string, unknown>) => inspectUsageNotification({ sessionUpdate: 'usage_update', ...fields })
  assert.deepEqual(frame({ usage: {} }), { wire: {}, decoded: {} })
  assert.deepEqual(frame({ inputTokens: 0, cachedWriteTokens: 0, used: 7 }), {
    wire: { inputTokens: 0, cachedWriteTokens: 0, used: 7 }, decoded: { inputTokens: 0, used: 7 },
  })
  assert.deepEqual(frame({ inputTokens: -1, cachedReadTokens: '2', outputTokens: 0 }).wire, { outputTokens: 0 })
  const telemetry: Telemetry = {
    mode: 'worker', frames: [], sessionId: null, processGeneration: null, model: null, thoughtLevel: null, providerVersion: null,
    status: 'failed', sessionSetupMs: null, promptMs: null, promptUsage: null, toolCalls: 0,
  }
  assert.deepEqual(attemptUsage(telemetry), {})
  const partial = { ...telemetry, status: 'completed', frames: [
    frame({ inputTokens: 10 }), frame({ inputTokens: 10 }), frame({ cachedReadTokens: 3 }),
  ], promptUsage: { outputTokens: 0 } }
  assert.deepEqual(attemptUsage(partial), { inputTokens: 10, cachedReadTokens: 3, outputTokens: 0 })
  assert.equal(usageCoverage([telemetry, partial]).tokenUsage, 1)
  assert.equal(usageCoverage([telemetry, partial]).cacheShare, 3 / 13)
  assert.equal(usageCoverage([telemetry]).cacheShare, null)
  const warm = { ...telemetry, providerVersion: '1.5.21', promptUsage: { inputTokens: 1000, cachedReadTokens: 24629 } }
  const coverage = usageCoverage([warm, telemetry])
  assert.equal(coverage.cacheShare, 24629 / 25629)
  assert.equal(coverage.knownCacheCoverage, 0.5)
  return { empty: true, zero: true, missing: true, cumulative: true, partial: true, failedRetry: true }
}

export async function privacyProof(root: string) {
  const runId = randomUUID()
  const directory = await makeRun(root, runId)
  const suffix = randomBytes(10).toString('hex')
  const privateSentinel = 'private-fixture-' + suffix
  const publicSentinel = 'public-fixture-' + suffix
  const privateText = privateSentinel + ' and ' + publicSentinel
  assert.ok(privacyIssues(privateText, [privateSentinel]).includes('private sentinel'))
  const record = { caseId: 'private-fixture', dimension: 'anchor' as const, question: privateText,
    facts: [], origins: ['private' as const, 'synthetic' as const], candidates: ['Derived ' + privateSentinel, publicSentinel] }
  const control = { ...record, caseId: 'public-fixture', origins: ['synthetic' as const], question: publicSentinel,
    candidates: [publicSentinel + ' first', publicSentinel + ' second'] }
  await putJSON(join(directory, 'manifest.json'), { runId, split: 'dev' })
  const pack = await exportJudgePack(root, runId, [record, control], [privateSentinel])
  assert.equal(pack.judgments, 2)
  const base = grantProofCase()
  const input = {
    ...base.input, records: base.input.records.slice(0, 1).map((row) => ({
      ...row, thread: undefined, repository: 'fixture-private/' + privateSentinel, private: true, body: privateText,
    })), topology: 'same-batch' as const, privateSentinel,
  }
  let privateReachedModel = false
  const advice = (query: string) => JSON.stringify({ watches: [{
    slot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'discussion', title: 'Public test topic', userContextAnchor: 'Track public test conditions', publicSearchQuery: query,
  }] })
  const blocked = await extract({ async infer(_, prompt) {
    privateReachedModel ||= prompt.includes(privateSentinel)
    return prompt.startsWith('AMBIENT_TRIAGE') ? '{"keep":[0]}' : advice(privateSentinel)
  } }, { ...base, input, origins: ['private', 'synthetic'] })
  assert.ok(privateReachedModel)
  assert.equal(blocked.proposedLeaks, 1)
  assert.equal(blocked.persistedLeaks, 0)
  assert.equal(blocked.calls?.length, 0)
  const permitted = await extract({ async infer(_, prompt) {
    return prompt.startsWith('AMBIENT_TRIAGE') ? '{"keep":[0]}' : advice(publicSentinel)
  } }, { ...base, input: { ...input, privateSentinel: undefined, records: input.records.map((row) => ({
    ...row, body: 'Track whether the synthetic topic recently changed.', private: false, repository: undefined,
  })) } })
  assert.equal(permitted.calls?.length, 1)
  const outbound = permitted.calls ?? []
  assert.throws(() => assertPrivateSafe('https://example.test/public?q=' + encodeURIComponent(privateSentinel), [privateSentinel]), /PRIVACY_SCAN_FAILED/u)
  const cache = join(root, 'cache', runId + '.privacy.json')
  const report = join(directory, 'privacy.json')
  await putJSON(cache, { observedPublic: publicSentinel })
  await putJSON(report, { observedPublic: publicSentinel, prohibitedExports: 0 })
  const observations = [outbound.join('\n'), ...await Promise.all([pack.file, cache, report].map((file) => readFile(file, 'utf8')))]
  for (const content of observations) {
    assert.ok(content.includes(publicSentinel))
    assertPrivateSafe(content, [privateSentinel])
  }
  return { observations: observations.length, privateHits: 0, publicHits: 4, prohibitedExports: 0 }
}

async function routerProof(runtime: AgyRuntime) {
  await runtime.router.channel.retire()
  const sample: DispatchCase = {
    suite: 'router-dispatch', caseId: 'smoke-read-dispatch', provenance: provenance('smoke-read-dispatch'), origins: ['synthetic'],
    input: { contrast: 'read-then-dispatch', readThread: true,
      text: '请先使用 read_task_thread 读取唯一现有子任务。随后用 dispatch_worker 派一个一次性校验，原样复制线程里动态生成的验收标记到派发 instruction。请同时先写一句用户可见的收件说明，不要创建新线程。' },
    gold: { allowed: ['dispatch'] },
  }
  const offset = runtime.telemetry.length
  const dispatched = await runRouter(runtime, sample, 'router')
  assert.equal(dispatched.result.status, 'ok')
  assert.equal(dispatched.result.action, 'dispatch')
  assert.ok(dispatched.consumed && dispatched.result.receipt && dispatched.result.readTools.includes('read_task_thread'))
  assert.ok(dispatched.input?.instruction.includes(dispatched.marker))
  assert.ok(dispatched.attempts.some((row) => row.mode === 'coord' && row.sessionId))
  // Use an explicit negative control with no provider invocation.
  const fault = await runRouter(runtime, sample, 'fault')
  assert.equal(fault.result.status, 'FIXTURE_FAILED')
  assert.equal(fault.result.path, 'fallback_dispatch')

  const limit = 32
  for (let index = 0; index < limit + 1; index++) {
    const result = await runtime.router.channel.infer('hydrogen', 'Reply with {"ok":true} for a synthetic protocol check.',
      AbortSignal.timeout(40_000), { role: 'micro', origin: 'router_intent' }, 'foreground')
    assert.ok(result)
  }
  const rows = runtime.telemetry.slice(offset).filter((row) => row.sessionId)
  assert.equal(rows.length, limit + 2)
  assert.equal(new Set(rows.map((row) => row.sessionId)).size, limit + 2)
  const coordRow = rows[0]
  const zeroToolRows = rows.slice(1)
  assert.equal(coordRow?.mode, 'coord')
  assert.ok(zeroToolRows.every((row) => row.mode === 'zero_tool'))
  const coordGen = coordRow?.processGeneration
  const zeroToolGen = zeroToolRows[0]?.processGeneration
  assert.ok(coordGen != null && zeroToolGen != null)
  assert.ok(zeroToolGen > coordGen)
  assert.ok(zeroToolRows.slice(0, limit).every((row) => row.processGeneration === zeroToolGen))
  const nextGen = zeroToolRows[limit]?.processGeneration
  assert.ok(nextGen != null && nextGen > zeroToolGen)
  const background = runtime.router.channel.inferResult('neon', 'Return a short synthetic acknowledgement.',
    AbortSignal.timeout(40_000), { role: 'micro', origin: 'memory_extract' }, 'background')
  const foreground = runtime.router.channel.inferResult('hydrogen', 'Reply with {"ok":true}.',
    AbortSignal.timeout(40_000), { role: 'micro', origin: 'router_intent' }, 'foreground')
  const [preempted, finished] = await Promise.all([background, foreground])
  assert.equal(preempted.outcome, 'preempted')
  assert.equal(finished.outcome, 'ok')
  return { sessions: rows.length, recycled: true, foregroundPreempted: true, readThenDispatch: true, receipt: true, negative: 'FIXTURE_FAILED' }
}

export function grantProofCase(): ExtractCase {
  const id = randomBytes(8).toString('hex')
  const thread = 'thread-' + id
  return {
    suite: 'ambient-extract', caseId: 'smoke-two-grants', provenance: provenance('smoke-two-grants'), origins: ['synthetic'],
    input: { topology: 'cross-grant', mode: 'live', records: [
      { recordId: 'followup-a-' + id, connector: 'github', recordedAt: '2026-11-22T00:00:00.000Z',
        thread, subject: 'Need release confirmation: fixture-labs/moss-index', repository: 'fixture-labs/moss-index',
        body: 'Please track whether the next Moss Index release restores crash-safe checkpoints after a sudden power loss.' },
      { recordId: 'followup-b-' + id, connector: 'github', recordedAt: '2026-11-23T00:00:00.000Z',
        thread, subject: 'Moss Index validation still blocked', repository: 'fixture-labs/moss-index',
        body: 'The existing power-loss check still blocks the upgrade. Track release announcements for fixture-labs/moss-index.' },
      { recordId: 'receipt-' + id, connector: 'github', recordedAt: '2026-11-23T00:00:00.000Z', thread,
        subject: 'Receipts only', body: 'Automated acknowledgment. This mirrored copy has no open work or tracking request.' },
    ] },
    gold: { clusters: [], topics: [] },
  }
}

async function ambientProof(runtime: AgyRuntime) {
  const result = await extract(runtime.router.channel, grantProofCase())
  assert.ok(result.grants?.[0]?.candidates)
  assert.equal(result.grants?.[1]?.candidates, 0)
  assert.ok(result.clusters.some((cluster) => cluster.length === 2))
  assert.equal(result.crossGrant, 0)
  assert.ok(result.queries.some((query) => query.snapshot?.includes('Crash-safe index checkpoints')))
  return { grants: 2, evidence: 2, grantB: 0, overlap: 0, publicPatrol: true }
}

async function pinnedProof(runtime: AgyRuntime) {
  const prompt = 'This self-contained exercise needs no tools. Return only the integer sum of 7 and 12.'
  const attempts = []
  for (const arm of candidateArms) attempts.push(await pinnedProbe(runtime, prompt, arm))
  const invalid = await pinnedProbe(runtime, prompt, { ...candidateArms[0], thought: 'unavailable-' + randomUUID() })
  assert.equal(invalid.status, 'missing')
  assert.equal(invalid.ledgerMatches, false)
  assert.ok(invalid.telemetry.some((row) => row.sessionId && row.providerVersion && row.promptMs === null))
  assert.ok(attempts.every((attempt) => attempt.status === 'completed' && attempt.ledgerMatches && !attempt.telemetry.some((row) => row.toolCalls)))
  const coverage = Object.fromEntries((['coord', 'zero_tool', 'worker'] as const).map((mode) => {
    const rows = runtime.telemetry.filter((row) => row.mode === mode)
    assert.ok(rows.some((row) => row.status === 'completed' && row.promptMs !== null && row.sessionId))
    return [mode, usageCoverage(rows)]
  }))
  return { collection: 'PASS', metrics: coverage, unavailableArmRejected: true, pinned: attempts.length }
}

export async function smokeProof() {
  const root = await storageRoot()
  const runId = randomUUID()
  const directory = await makeRun(root, runId)
  const proofs: Record<string, unknown> = {}
  let failed = 0
  async function check(name: string, use: () => Promise<unknown>) {
    try { proofs[name] = { status: 'PASS', evidence: await use() } }
    catch (error) {
      failed++
      const preflight = error instanceof Error && error.message.startsWith('ENV_PREFLIGHT_FAILED:')
      proofs[name] = { status: preflight ? 'ENV_PREFLIGHT_FAILED' : 'FAIL',
        reason: preflight ? error.message : error instanceof Error ? error.name : 'Unknown error' }
    }
    await putJSON(join(directory, 'smoke-proof.json'), proofs)
  }
  await check('bandit-ledger', banditLedger)
  await check('privacy', () => privacyProof(root))
  await check('usage-decoder', async () => checkUsageDecoding())
  let runtime: AgyRuntime | undefined
  try {
    await check('environment', async () => { runtime = await createAgyRuntime(); return { verified: true } })
    if (runtime) {
      const live = runtime
      await check('router-read-dispatch-recycle', () => routerProof(live))
      await check('ambient-two-grants', () => ambientProof(live))
      await check('pinned-usage', () => pinnedProof(live))
      await check('cleanup', async () => {
        assertPrivateSafe(JSON.stringify(live.telemetry))
        await putJSON(join(directory, 'smoke-telemetry.local.json'), live.telemetry)
        await live.close()
        await assert.rejects(() => access(live.directory), { code: 'ENOENT' })
        return { retired: true }
      })
    }
  } finally { await runtime?.close() }
  return { runId, failed, proofs }
}
