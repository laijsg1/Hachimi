import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import {
  ambientRepeatThemeCooldownMs,
  createAmbientRepeatThemePort,
  listActiveRepeatThemes,
  recordRepeatThemeObservationsInTransaction,
} from '../src/db/ambient-alert-themes.ts'
import { recordAmbientAlertInTransaction } from '../src/db/ambient-alerts.ts'
import { commitAmbientPageWithAlerts } from '../src/db/ambient-watch.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { ambientAlertsV3Version } from '../src/db/migration-ambient-alerts-v3.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import {
  evaluateAmbientAlerts,
  formatAmbientAlertsMessage,
  normalizeAlertInputText,
} from '../src/services/ambient-alerts.ts'
import type { AmbientInference } from '../src/services/ambient-inference.ts'
import { sanitizePrivateAlertText } from '../src/services/ambient-public-data.ts'
import { checkLatestReopen, expectLatestSchema, removeAmbientSchema } from './support/schema.ts'

const baseNow = Date.parse('2026-11-24T12:00:00Z')
const hour = 3_600_000
const signal = new AbortController().signal
const identity = (text: string) => text
const scrubIdentity = <T>(use: (redact: (text: string) => string) => T) => use(identity)

function makeMailSource(accountId = 'mail-repeat-1') {
  return {
    connectorKind: 'composio' as const,
    accountId,
    connectedAccountId: 'conn-' + accountId,
    label: 'Mail',
    tools: { GMAIL_FETCH_EMAILS: '20251103_00:hash' },
    scope: 'gmail_inbox_sent_v3',
    scopeHint: 'Inbox & Sent',
  }
}

function setupApprovedGrant(db: ReturnType<typeof openDatabase>, nowMs: number, accountId = 'mail-repeat-1') {
  const source = makeMailSource(accountId)
  reconcileAmbientSources(db, [source], nowMs)
  const invited = ambientGrants(db).find((g) => g.accountId === accountId)!
  expect(changeAmbientGrant(db, invited.id, { action: 'approve', grantGeneration: invited.grantGeneration }, nowMs, source)).toBe(true)
  return { grant: getAmbientGrant(db, invited.id)!, source }
}

it('migrates v36 to v37 with STRICT ambient_alert_themes table, cascades on revoke, and rolls back cleanly', async () => {
  expect(latestVersion).toBeGreaterThanOrEqual(ambientAlertsV3Version)
  expect(ambientAlertsV3Version).toBe(38)
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-v37-'))
  const dbPath = join(dir, 'gateway.sqlite')
  try {
    {
      using v36 = openDatabase(dbPath, 36)
      expect(v36.prepare('PRAGMA user_version').get()).toEqual({ user_version: 36 })
      expect(v36.prepare("SELECT name FROM sqlite_schema WHERE name = 'ambient_alert_themes'").get()).toBeUndefined()
    }
    checkLatestReopen(dbPath, (db) => {
      expectLatestSchema(db)
      expect(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'ambient_alert_themes'").get()).toEqual({ strict: 1 })
      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ambient_alert_themes'")
        .all()
        .map((row) => row.name)
      expect(indexes).toContain('ambient_alert_themes_recent')
    })
    {
      using db = openDatabase(dbPath)
      const { grant, source } = setupApprovedGrant(db, baseNow - 2 * hour)
      const port = createAmbientRepeatThemePort(db, grant, {
        sanitizeLabel: (text) => sanitizePrivateAlertText(text, (val) => val.replaceAll('SECRET_VAL_99', '[已隐藏]')),
      })
      port.recordObservations([{
        themeKey: 'build-pipeline:service-alpha',
        themeLabel: 'Build failures SECRET_VAL_99 <b>bold</b>',
        objectIds: ['obj-1'],
        observedAtMs: baseNow - hour,
      }], baseNow)
      const active = port.listActive(baseNow)
      expect(active).toHaveLength(1)
      expect(active[0]!.themeLabel).toBe('Build failures [已隐藏] bold')

      // Pause + resume preserves repeat theme state
      expect(changeAmbientGrant(db, grant.id, { action: 'pause', grantGeneration: grant.grantGeneration }, baseNow + 1000, source)).toBe(true)
      const paused = getAmbientGrant(db, grant.id)!
      expect(changeAmbientGrant(db, paused.id, { action: 'enable', grantGeneration: paused.grantGeneration }, baseNow + 2000, source)).toBe(true)
      expect(listActiveRepeatThemes(db, grant.id, baseNow + 2000)).toHaveLength(1)

      // Revoke clears ambient_alert_themes rows
      const resumed = getAmbientGrant(db, grant.id)!
      expect(changeAmbientGrant(db, resumed.id, { action: 'revoke', grantGeneration: resumed.grantGeneration }, baseNow + 3000, source)).toBe(true)
      expect(listActiveRepeatThemes(db, grant.id, baseNow + 3000)).toEqual([])

      // Rollback helper drops ambient_alert_themes cleanly without FK errors
      removeAmbientSchema(db)
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'ambient_alert_themes'").get()).toBeUndefined()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('fences repeat theme observations against stale grantGeneration and deduplicates seen objectIds idempotently', () => {
  using db = openDatabase(':memory:')
  const { grant, source } = setupApprovedGrant(db, baseNow - 2 * hour)
  const staleGrant = { ...grant }

  // Advance grant generation via pause + enable so staleGrant no longer matches live grantGeneration
  expect(changeAmbientGrant(db, grant.id, { action: 'pause', grantGeneration: grant.grantGeneration }, baseNow - hour, source)).toBe(true)
  const paused = getAmbientGrant(db, grant.id)!
  expect(changeAmbientGrant(db, paused.id, { action: 'enable', grantGeneration: paused.grantGeneration }, baseNow - 30 * 60_000, source)).toBe(true)
  const liveGrant = getAmbientGrant(db, grant.id)!

  const staleApplied = transaction(db, () =>
    recordRepeatThemeObservationsInTransaction(db, staleGrant, [{
      themeKey: 'recurring-warning:job-a',
      themeLabel: 'Recurring job warning',
      objectIds: ['r1'],
      observedAtMs: baseNow - 10_000,
    }], baseNow),
  )
  expect(staleApplied).toBe(false)
  expect(listActiveRepeatThemes(db, grant.id, baseNow)).toEqual([])

  const port = createAmbientRepeatThemePort(db, liveGrant)
  port.recordObservations([{
    themeKey: 'recurring-warning:job-a',
    themeLabel: 'Recurring job warning',
    objectIds: ['r1', 'r2'],
    observedAtMs: baseNow - 10_000,
  }], baseNow)
  // Re-recording overlapping IDs must not double-count
  port.recordObservations([{
    themeKey: 'RECURRING-WARNING:JOB-A',
    themeLabel: 'Recurring job warning',
    objectIds: ['r2', 'r3'],
    observedAtMs: baseNow - 5_000,
  }], baseNow + 1000)

  const active = port.listActive(baseNow + 1000)
  expect(active).toHaveLength(1)
  expect(active[0]).toMatchObject({
    themeKey: 'recurring-warning:job-a',
    occurrenceCount: 3,
    seenObjectIds: ['r1', 'r2', 'r3'],
  })
})

it('aggregates recurring grayscale themes across batches, alerts on exact threshold-crossing slot, and resets atomically on commit', async () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, baseNow - 20 * hour)
  let { grant } = setupApprovedGrant(db, baseNow - 20 * hour)

  const seenJudgeInputs: string[] = []
  const seenTriageInputs: string[] = []
  const channel: AmbientInference = {
    async infer(_tier, prompt, _signal, usage) {
      if (usage.origin === 'ambient_alert_triage') {
        seenTriageInputs.push(prompt)
        const json = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { items: { slot: number; subject: string }[] }
        const slots = json.items.map((item) => item.slot)
        return JSON.stringify({
          candidates: [],
          repeatThemes: [{
            themeKey: 'service-retry-failure:billing-worker',
            themeLabel: 'Billing worker retry failures',
            slots,
          }],
        })
      }
      if (usage.origin === 'ambient_alert_judge') {
        seenJudgeInputs.push(prompt)
        const json = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
          items: { slot: number; repeatContext?: { totalOccurrences: number } }[]
        }
        const first = json.items[0]!
        return JSON.stringify({
          alerts: [{
            slot: first.slot,
            urgency: 'medium',
            title: `Billing worker 连续失败（共 ${first.repeatContext?.totalOccurrences ?? 0} 次）`,
            summary: 'billing-worker 在多批次中持续出现重试失败，请检查任务队列。',
          }],
        })
      }
      return undefined
    },
  }

  // Wave 1: 2 occurrences -> stays silent, persisted in ambient_alert_themes
  const wave1Now = baseNow - 10 * hour
  const wave1Alerts = await evaluateAmbientAlerts({
    channel,
    sourceLabel: 'Mail',
    records: [
      { id: 'rep-1', version: 'v1', subject: 'Worker failure #1', snippet: 'retry failed', updated: wave1Now - 20 * 60_000 },
      { id: 'rep-2', version: 'v1', subject: 'Worker failure #2', snippet: 'retry failed', updated: wave1Now - 10 * 60_000 },
    ],
    activeMemory: [],
    scrub: scrubIdentity,
    now: wave1Now,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(wave1Alerts).toEqual([])
  expect(seenJudgeInputs).toHaveLength(0)
  expect(listActiveRepeatThemes(db, grant.id, wave1Now)[0]).toMatchObject({
    themeKey: 'service-retry-failure:billing-worker',
    occurrenceCount: 2,
    lastAlertedAtMs: null,
  })

  // Wave 2 (+5h): 2 more occurrences (rep-3, rep-4) -> total 4 >= 3!
  // Stage 1 receives recentRepeatThemes; exact threshold-crossing slot is rep-3 (3rd overall), NOT rep-1/rep-2!
  const wave2Now = wave1Now + 5 * hour
  const wave2Alerts = await evaluateAmbientAlerts({
    channel,
    sourceLabel: 'Mail',
    records: [
      { id: 'rep-4', version: 'v1', subject: 'Worker failure #4', snippet: 'retry failed', updated: wave2Now - 5 * 60_000 },
      { id: 'rep-3', version: 'v1', subject: 'Worker failure #3', snippet: 'retry failed', updated: wave2Now - 15 * 60_000 },
    ],
    activeMemory: [],
    scrub: scrubIdentity,
    now: wave2Now,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(seenTriageInputs[1]).toContain('recentRepeatThemes')
  expect(seenTriageInputs[1]).toContain('service-retry-failure:billing-worker')
  expect(wave2Alerts).toHaveLength(1)
  expect(wave2Alerts[0]).toMatchObject({
    id: 'rep-3',
    urgency: 'medium',
    repeatThemeKey: 'service-retry-failure:billing-worker',
    repeatThemeSeenIds: ['rep-3', 'rep-4'],
  })
  expect(seenJudgeInputs).toHaveLength(1)
  expect(seenJudgeInputs[0]).toContain('"totalOccurrences":4')
  expect(seenJudgeInputs[0]).toContain('"priorOccurrences":2')

  // Before commit, DB theme has NOT advanced last_alerted_at_ms (uncommitted safety)
  expect(listActiveRepeatThemes(db, grant.id, wave2Now)[0]?.lastAlertedAtMs).toBeNull()

  // Atomic commit via commitAmbientPageWithAlerts resets count to 0 and starts 4h cooldown
  const committed = commitAmbientPageWithAlerts(db, grant, {
    cursor: '{"wave":2}',
    objects: [],
    alerts: wave2Alerts,
  }, wave2Now, undefined, grant.intervalMs, {
    sessionId,
    sourceLabel: 'Mail',
    format: (items) => formatAmbientAlertsMessage('Mail', items, 'zh-CN'),
  })
  expect(committed.committed).toBe(true)
  expect(committed.message).toBeDefined()
  expect(listActiveRepeatThemes(db, grant.id, wave2Now)[0]).toMatchObject({
    occurrenceCount: 0,
    lastAlertedAtMs: wave2Now,
  })
  grant = getAmbientGrant(db, grant.id)!

  // Wave 3 (+1h, still inside 4h cooldown): 4 more occurrences stay silent and are absorbed into seenObjectIds
  const wave3Now = wave2Now + hour
  const wave3Alerts = await evaluateAmbientAlerts({
    channel,
    sourceLabel: 'Mail',
    records: [
      { id: 'rep-5', version: 'v1', subject: 'Worker failure #5', snippet: 'retry failed', updated: wave3Now - 20_000 },
      { id: 'rep-6', version: 'v1', subject: 'Worker failure #6', snippet: 'retry failed', updated: wave3Now - 15_000 },
      { id: 'rep-7', version: 'v1', subject: 'Worker failure #7', snippet: 'retry failed', updated: wave3Now - 10_000 },
      { id: 'rep-8', version: 'v1', subject: 'Worker failure #8', snippet: 'retry failed', updated: wave3Now - 5_000 },
    ],
    activeMemory: [],
    scrub: scrubIdentity,
    now: wave3Now,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(wave3Alerts).toEqual([])
  expect(seenJudgeInputs).toHaveLength(1)
  expect(listActiveRepeatThemes(db, grant.id, wave3Now)[0]).toMatchObject({
    occurrenceCount: 0,
    lastAlertedAtMs: wave2Now,
  })

  // Wave 4 (+4.5h after Wave 2, cooldown expired): 3 new occurrences re-trigger on exact 3rd item (rep-11)
  const wave4Now = wave2Now + ambientRepeatThemeCooldownMs + 30 * 60_000
  const wave4Alerts = await evaluateAmbientAlerts({
    channel,
    sourceLabel: 'Mail',
    records: [
      { id: 'rep-9', version: 'v1', subject: 'Worker failure #9', snippet: 'retry failed', updated: wave4Now - 30_000 },
      { id: 'rep-10', version: 'v1', subject: 'Worker failure #10', snippet: 'retry failed', updated: wave4Now - 20_000 },
      { id: 'rep-11', version: 'v1', subject: 'Worker failure #11', snippet: 'retry failed', updated: wave4Now - 10_000 },
    ],
    activeMemory: [],
    scrub: scrubIdentity,
    now: wave4Now,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(wave4Alerts).toHaveLength(1)
  expect(wave4Alerts[0]?.id).toBe('rep-11')

  // Direct recordAmbientAlertInTransaction also commits theme reset atomically
  transaction(db, () => recordAmbientAlertInTransaction(db, {
    grant,
    sessionId,
    items: wave4Alerts,
    now: wave4Now,
    sourceLabel: 'Mail',
    formatText: (items) => formatAmbientAlertsMessage('Mail', items, 'zh-CN'),
  }))
  expect(listActiveRepeatThemes(db, grant.id, wave4Now)[0]).toMatchObject({
    occurrenceCount: 0,
    lastAlertedAtMs: wave4Now,
  })
})

it('handles same-batch bursts by alerting once on the 3rd chronological item and lets Neon reject pure-noise misclassifications', async () => {
  const burstRecords = Array.from({ length: 6 }, (_, index) => ({
    id: `burst-${index + 1}`,
    version: 'v1',
    subject: `Workflow run failed #${index + 1}`,
    snippet: 'check failed on branch',
    updated: baseNow - (6 - index) * 60_000,
  }))
  const judgePayloads: string[] = []
  const alerts = await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, prompt, _signal, usage) {
        if (usage.origin === 'ambient_alert_triage') {
          return JSON.stringify({
            candidates: [],
            repeatThemes: [{
              themeKey: 'workflow-burst:repo-x',
              themeLabel: 'Workflow run failures on repo-x',
              slots: [0, 1, 2, 3, 4, 5],
            }],
          })
        }
        judgePayloads.push(prompt)
        return JSON.stringify({
          alerts: [{
            slot: 2,
            urgency: 'medium',
            title: 'repo-x 批量工作流失败（6 次）',
            summary: '同一提交触发了 6 次工作流失败。',
          }],
        })
      },
    },
    sourceLabel: 'Mail',
    records: burstRecords,
    activeMemory: [],
    scrub: scrubIdentity,
    now: baseNow,
    signal,
  })
  expect(alerts).toHaveLength(1)
  expect(alerts[0]!.id).toBe('burst-3')
  expect(judgePayloads).toHaveLength(1)
  expect(judgePayloads[0]).toContain('"totalOccurrences":6')

  // If Stage 1 mistakenly puts pure-noise OTP burst in repeatThemes, Neon abstains -> 0 alerts
  const noiseRejected = await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, _prompt, _signal, usage) {
        if (usage.origin === 'ambient_alert_triage') {
          return JSON.stringify({
            candidates: [],
            repeatThemes: [{ themeKey: 'otp-codes', themeLabel: 'OTP codes', slots: [0, 1, 2, 3] }],
          })
        }
        return JSON.stringify({ alerts: [] })
      },
    },
    sourceLabel: 'Mail',
    records: Array.from({ length: 4 }, (_, i) => ({
      id: `otp-${i}`,
      version: 'v1',
      subject: `Sign-in code 10000${i}`,
      snippet: 'One-time code',
      updated: baseNow - (4 - i) * 60_000,
    })),
    activeMemory: [],
    scrub: scrubIdentity,
    now: baseNow,
    signal,
  })
  expect(noiseRejected).toEqual([])
})

it('strips truncated HTML/CSS boilerplate, decodes safe entities without fabricating tags, preserves prose, and omits duplicate body', async () => {
  const truncatedCssHtml = [
    '<!DOCTYPE html><html><head><meta charset="utf-8">',
    '<style type="text/css">a:hover { color: #08c; text-decoration: underline !important; }',
    '@media only screen { body * { font-family: "Helvetica Neue", Arial, sans-serif !important; }',
    '.hero { background-color: #fff; line-height: 1.4; ',
  ].join('\n')
  expect(normalizeAlertInputText(truncatedCssHtml, identity)).toBe('')

  const unclosedInlineCssHtml = [
    '<html xmlns="http://www.w3.org/1999/xhtml"><body>',
    '96',
    '@media only screen {',
    '  a:hover { color: #08c; text-decoration: underline !important }',
    '  body * { font-family: "SF Pro", Arial, sans-serif !important;',
  ].join('\n')
  expect(normalizeAlertInputText(unclosedInlineCssHtml, identity)).toBe('')

  const htmlWithRealProse = [
    '<!DOCTYPE HTML><html><head><style>a:hover { color: #08c; }</style></head>',
    '<body><p>A payment of $49.00 failed. We&#39;re unable to renew &amp; need action.</p>',
    '<p>Encoded angle &lt;script&gt; stays escaped.</p></body></html>',
  ].join('\n')
  const cleanedProse = normalizeAlertInputText(htmlWithRealProse, identity)
  expect(cleanedProse).toContain("A payment of $49.00 failed. We're unable to renew & need action.")
  expect(cleanedProse).toContain('Encoded angle &lt;script&gt; stays escaped.')
  expect(cleanedProse).not.toContain('<script>')

  // Plain text JSON / code is never treated as HTML CSS boilerplate
  const plainCode = 'Build error in config { font-family: "mono" } — We&#39;re blocked.'
  expect(normalizeAlertInputText(plainCode, identity)).toBe('Build error in config { font-family: "mono" } — We\'re blocked.')

  // In Stage 2 judge payload: CSS-only body and duplicate body===snippet are omitted, while currentTime is placed after static fields
  let capturedTriagePayload = ''
  let capturedJudgePayload = ''
  await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, prompt, _signal, usage) {
        const jsonPart = prompt.slice(prompt.indexOf('\n') + 1)
        if (usage.origin === 'ambient_alert_triage') {
          capturedTriagePayload = jsonPart
          return JSON.stringify({ candidates: [0, 1] })
        }
        capturedJudgePayload = jsonPart
        return JSON.stringify({ alerts: [] })
      },
    },
    sourceLabel: 'Mail',
    records: [
      {
        id: 'html-css',
        version: 'v1',
        subject: 'Action Required: Identity Verification',
        snippet: 'We&#39;re waiting for your ID document to complete review.',
        bodyText: unclosedInlineCssHtml,
        updated: baseNow - 60_000,
      },
      {
        id: 'dup-body',
        version: 'v1',
        subject: 'Card payment declined',
        snippet: 'Your transaction of $99 failed due to insufficient balance.',
        bodyText: 'Your transaction of $99 failed due to insufficient balance.',
        updated: baseNow - 30_000,
      },
    ],
    activeMemory: [{ category: 'preference', content: 'Always alert on payment failures.' }],
    scrub: scrubIdentity,
    now: baseNow,
    signal,
  })

  // Prefix cache ordering: static/slow-changing keys come BEFORE currentTime and items
  expect(capturedTriagePayload.indexOf('"alertPreferences"')).toBeLessThan(capturedTriagePayload.indexOf('"currentTime"'))
  expect(capturedTriagePayload.indexOf('"activeMemory"')).toBeLessThan(capturedTriagePayload.indexOf('"currentTime"'))
  expect(capturedTriagePayload.indexOf('"currentTime"')).toBeLessThan(capturedTriagePayload.indexOf('"items"'))

  expect(capturedJudgePayload.indexOf('"locale"')).toBeLessThan(capturedJudgePayload.indexOf('"currentTime"'))
  expect(capturedJudgePayload.indexOf('"alertPreferences"')).toBeLessThan(capturedJudgePayload.indexOf('"currentTime"'))
  expect(capturedJudgePayload.indexOf('"currentTime"')).toBeLessThan(capturedJudgePayload.indexOf('"items"'))

  const judgeData = JSON.parse(capturedJudgePayload) as { items: { slot: number; snippet: string; body?: string }[] }
  expect(judgeData.items[0]!.snippet).toBe("We're waiting for your ID document to complete review.")
  expect(judgeData.items[0]!.body).toBeUndefined()
  expect(judgeData.items[1]!.body).toBeUndefined()
})

it('chunks >5 Stage 2 candidates, retries once on transient unavailability, isolates chunk failures, and fails fast on fatal errors', async () => {
  // 1) 7 candidates -> chunked into 5 + 2; first Stage 2 call returns undefined (transient), retry succeeds!
  const records = Array.from({ length: 7 }, (_, i) => ({
    id: `cand-${i}`,
    version: 'v1',
    subject: `Urgent item ${i}`,
    snippet: `Action needed for ${i}`,
    updated: baseNow - (7 - i) * 60_000,
  }))
  const judgeChunkSizes: number[] = []
  let judgeCalls = 0
  const errors: unknown[] = []
  const alerts = await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, prompt, _signal, usage) {
        if (usage.origin === 'ambient_alert_triage') {
          return JSON.stringify({ candidates: [0, 1, 2, 3, 4, 5, 6] })
        }
        judgeCalls++
        const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { items: { slot: number }[] }
        judgeChunkSizes.push(parsed.items.length)
        if (judgeCalls === 1) return undefined // transient model unavailable -> retried once
        const firstSlot = parsed.items[0]!.slot
        return JSON.stringify({
          alerts: [{ slot: firstSlot, urgency: 'high', title: `Alert ${firstSlot}`, summary: `Summary ${firstSlot}` }],
        })
      },
    },
    sourceLabel: 'Mail',
    records,
    activeMemory: [],
    scrub: scrubIdentity,
    now: baseNow,
    signal,
    onError: (err) => errors.push(err),
  })
  expect(errors).toEqual([])
  expect(judgeChunkSizes).toEqual([5, 5, 2])
  expect(alerts.map((a) => a.id)).toEqual(['cand-0', 'cand-5'])

  // 2) Second chunk permanently fails (syntax error) -> first chunk's accepted alert is preserved, onError called once
  const chunkErrors: unknown[] = []
  const partial = await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, prompt, _signal, usage) {
        if (usage.origin === 'ambient_alert_triage') {
          return JSON.stringify({ candidates: [0, 1, 2, 3, 4, 5] })
        }
        const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { items: { slot: number }[] }
        if (parsed.items[0]!.slot === 0) {
          return JSON.stringify({ alerts: [{ slot: 0, urgency: 'high', title: 'Chunk 1 ok', summary: 'Kept' }] })
        }
        return 'not-json'
      },
    },
    sourceLabel: 'Mail',
    records: records.slice(0, 6),
    activeMemory: [],
    scrub: scrubIdentity,
    now: baseNow,
    signal,
    onError: (err) => chunkErrors.push(err),
  })
  expect(partial.map((a) => a.id)).toEqual(['cand-0'])
  expect(chunkErrors).toHaveLength(1)

  // 3) Fatal fence error during transient retry aborts immediately without invoking extra retries
  const fence = vi.fn()
  const fatalErrors: unknown[] = []
  let inferAttempts = 0
  fence
    .mockImplementationOnce(() => undefined) // inferAmbient pre-reserve
    .mockImplementationOnce(() => { throw new Error('ambient_read_denied') }) // retry fence aborts!
  const aborted = await evaluateAmbientAlerts({
    channel: {
      async infer() {
        inferAttempts++
        return undefined
      },
    },
    sourceLabel: 'Mail',
    records: records.slice(0, 1),
    activeMemory: [],
    scrub: scrubIdentity,
    now: baseNow,
    signal,
    fence,
    onError: (err) => fatalErrors.push(err),
  })
  expect(aborted).toEqual([])
  expect(inferAttempts).toBe(1)
  expect(fatalErrors).toHaveLength(1)
  expect((fatalErrors[0] as Error).message).toBe('ambient_read_denied')
})
