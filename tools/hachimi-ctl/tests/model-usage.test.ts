import { join } from 'node:path'
import { randomInt, randomUUID } from 'node:crypto'
import { modelUsageSummarySchema } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { beginModelUsage, finishModelUsage } from '../../../apps/server/src/db/model-usage.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { getModelUsageSummary } from '../../../apps/server/src/services/model-usage-summary.ts'
import { seedGeneration } from '../../../apps/server/tests/support/usage-generation.ts'
import { runIsolatedCommand } from '../src/isolated-process.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 7000, interval: 25 }

it('reports the same mixed Worker window through the service, authenticated HTTP and CLI', async () => {
  const fixture = await workbenchFixture()
  const guard = 'usage-' + randomUUID()
  const secret = 'generation-only-' + randomUUID()
  const fromMs = Date.now()
  let stderr = ''
  try {
    const usage = (data: object) => ({ type: 'update', update: { sessionUpdate: 'usage_update', ...data } })
    const toolCallId = randomUUID()
    const tool = (sessionUpdate: string, status: string) => ({ type: 'update', update: { sessionUpdate, status, toolCallId, kind: 'read' } })
    await fixture.start({ steps: [gate(guard), tool('tool_call', 'in_progress'), tool('tool_call_update', 'completed'), usage({ size: 1000, used: 30 }),
      usage({ usage: { inputTokens: 199, cachedInputTokens: 37 } }),
      usage({ usage: { inputTokens: 200, cachedReadTokens: 41, outputTokens: 26 } }), chunk('usage complete')],
    }, { onOutput: (chunk) => { stderr += chunk } })
    const sent = await fixture.send(randomUUID(), 'Count the test numbers.')
    await expect.poll(() => fixture.reached(guard), poll).toBe(true)
    using db = openDatabase(fixture.isolation.database)
    const attempt = db.prepare("SELECT * FROM usage_attempts WHERE role='worker'").get()!
    expect(attempt).toMatchObject({ outcome: 'pending', capture: 'pending', origin: 'primary_worker',
      product_session_id: sent.turn.sessionId, worker_attempt_no: 1 })
    const model = 'actual-' + randomUUID()
    const otherModel = 'other-' + randomUUID()
    const firstRow = randomInt(50)
    {
      const binding = db.prepare('SELECT home_scope FROM session_bindings WHERE owner_turn_id=?').get(String(attempt.turn_id))
      const home = join(fixture.isolation.root, 'session-cache', 'worker', 'run', String(binding?.home_scope), 'home')
      using generations = seedGeneration(home, String(attempt.acp_session_id))
      generations.add(firstRow, model, 70, 30, 10, secret)
      generations.add(firstRow + 1, otherModel, 0, 0, 1, secret)
      generations.bad(firstRow + 2)
      await fixture.release(guard)
      await expect.poll(() => db.prepare('SELECT outcome FROM usage_attempts WHERE id=?').get(String(attempt.id))?.outcome, poll).toBe('completed')
    }
    expect(db.prepare('SELECT acp_input,acp_read,acp_output,capture,expected_calls FROM usage_attempts WHERE id=?').get(String(attempt.id)))
      .toEqual({ acp_input: 200, acp_read: 41, acp_output: 26, capture: 'partial', expected_calls: 3 })
    expect(db.prepare('SELECT usage FROM turns WHERE id=?').get(String(attempt.turn_id))?.usage).toBeTruthy()

    // Synthetic conflict and missing call counts exercise the same read path without rerunning a prompt.
    const conflict = {
      id: randomUUID(), context: { role: 'worker', origin: 'legacy_turn' } as const,
      processId: randomUUID(), processGeneration: 1, acpSessionId: randomUUID(),
      startedAtMs: Date.now(), providerVersion: null, negotiatedModel: null,
    }
    beginModelUsage(db, conflict)
    finishModelUsage(db, conflict, {
      outcome: 'completed', capture: 'read', expectedCalls: 1, basis: 'unknown',
      acp: { input: 90, read: 20, output: null, readConflict: true },
      calls: [{ rowid: 0, callKey: null, evidence: 'gen', model, inputTotal: 1050, inputMiss: 10,
        cacheRead: 1040, output: null, pairStatus: 'conflict' }],
    })
    beginModelUsage(db, { ...conflict, id: randomUUID(), processId: randomUUID() })
    const toMs = Date.now() + 1
    const query = { fromMs, toMs, role: 'worker' as const }
    const byModel = getModelUsageSummary(db, query)
    expect(byModel.scope).toMatchObject({ attempts: 3, unknownCountAttempts: 1, knownExpectedCalls: 4, overallPairCoverage: null })
    expect(byModel.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        model, observedCalls: 2, measuredCalls: 1, conflictPairs: 1, pairCoverage: 0.5,
        cacheHitRate: 0.3, cacheHitRateLowerBound: 30 / 1150,
      }),
      expect.objectContaining({
        model: otherModel, measuredInputTokens: 0, measuredCacheReadTokens: 0, pairCoverage: 1,
        cacheHitRate: null, cacheHitRateLowerBound: null,
      }),
      expect.objectContaining({
        model: null, observedCalls: 1, unknownPairs: 1, pairCoverage: 0, measuredInputTokens: null,
        cacheHitRate: null, cacheHitRateLowerBound: null,
      }),
    ]))
    const path = 'v2/model-usage?' + new URLSearchParams({ fromMs: String(fromMs), toMs: String(toMs), role: 'worker' })
    expect((await fetch(fixture.url() + '/api/' + path)).status).toBe(401)
    for (const value of ['fromMs=10&toMs=10', 'fromMs=0&toMs=1&role=bad', 'fromMs=0&toMs=1&fromMs=2', 'fromMs=NaN&toMs=1']) {
      expect((await fixture.api('v2/model-usage?' + value)).status).toBe(400)
    }
    const raw = await (await fixture.api(path)).text()
    expect(modelUsageSummarySchema.parse(JSON.parse(raw))).toEqual(byModel)
    const filtered = await fixture.api(path + '&model=' + model)
    expect(await filtered.json()).toEqual(getModelUsageSummary(db, { ...query, model }))
    await expect((await fixture.api('v2/model-usage?fromMs=0&toMs=1')).json()).resolves.toMatchObject({ groups: [], scope: { attempts: 0 } })
    const cli = await runIsolatedCommand('pnpm', ['--silent', '--filter', '@hachimi/ctl', 'usage-stats',
      '--url', fixture.url(), '--from-ms', String(fromMs), '--to-ms', String(toMs), '--role', 'worker'], {
      env: { ...process.env, HACHIMI_AUTH_TOKEN: fixture.headers.authorization.slice('Bearer '.length) },
    })
    expect(cli.exitCode, cli.errors).toBe(0)
    expect(JSON.parse(cli.output)).toEqual(byModel)
    const summaryCli = await runIsolatedCommand('pnpm', ['--silent', '--filter', '@hachimi/ctl', 'usage-stats',
      '--url', fixture.url(), '--from-ms', String(fromMs), '--to-ms', String(toMs), '--role', 'worker', '--summary'], {
      env: { ...process.env, HACHIMI_AUTH_TOKEN: fixture.headers.authorization.slice('Bearer '.length) },
    })
    expect(summaryCli.exitCode, summaryCli.errors).toBe(0)
    expect(summaryCli.output).toContain('cacheHitRateLowerBound=无法给出')
    expect(summaryCli.output).toContain('pairCoverage=')
    const stored = JSON.stringify([
      db.prepare('SELECT * FROM usage_attempts').all(), db.prepare('SELECT * FROM usage_calls').all(),
    ])
    for (const evidence of [stored, raw, cli.output, stderr]) {
      expect(evidence).not.toContain(secret)
      expect(evidence).not.toContain(fixture.isolation.environment.HOME)
    }
  } finally {
    await fixture.close()
  }
}, 15000)
