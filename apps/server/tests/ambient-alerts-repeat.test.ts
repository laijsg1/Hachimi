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
import { newBackfill, reserveAmbientBudget } from '../src/db/ambient-backfill.ts'
import { AmbientBudgetExceeded, claimAmbientIngest, reserveAmbientIngest } from '../src/db/ambient-lease.ts'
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
import type { AmbientBudgetLane } from '../src/services/ambient-alerts.ts'
import type { AmbientInference } from '../src/services/ambient-inference.ts'
import { sanitizePrivateAlertText } from '../src/services/ambient-public-data.ts'
import { stripHtmlCssToText } from '../src/services/ambient-text.ts'
import { createAmbientProjection } from '../src/services/broker-projection.ts'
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

it('strips truncated HTML/CSS boilerplate, decodes safe entities without fabricating tags, preserves numbers/#channel/.name/prose, and omits duplicate body', async () => {
  const truncatedCssHtml = [
    '<!DOCTYPE html><html><head><meta charset="utf-8">',
    '<style type="text/css">a:hover { color: #08c; text-decoration: underline !important; }',
    '@media only screen { body * { font-family: "Helvetica Neue", Arial, sans-serif !important; }',
    '.hero { background-color: #fff; line-height: 1.4; ',
  ].join('\n')
  expect(normalizeAlertInputText(truncatedCssHtml, identity)).toBe('')

  const unclosedInlineCssHtml = [
    '<html xmlns="http://www.w3.org/1999/xhtml"><body>',
    '@media only screen {',
    '  .hero, #banner { background-color: #fff; margin: 0; }',
    '  a:hover { color: #08c; text-decoration: underline !important }',
    '  body * { font-family: "SF Pro", Arial, sans-serif !important;',
  ].join('\n')
  expect(normalizeAlertInputText(unclosedInlineCssHtml, identity)).toBe('')

  // Structural normalizer must preserve standalone numbers, #channel, .name, and visible URLs while removing CSS blocks.
  const htmlWithNumbersAndIdentifiers = [
    '<!DOCTYPE html><html><head><style>.btn { padding: 8px; color: #fff; }</style></head><body>',
    '96',
    '<p>Incident 42 in #release-ops: missing .env.local on host (status 200).</p>',
    '<p>Details: <https://status.example.org/incidents/42></p>',
    '</body></html>',
  ].join('\n')
  const cleanedIdentifiers = stripHtmlCssToText(htmlWithNumbersAndIdentifiers)
  expect(cleanedIdentifiers).toContain('96')
  expect(cleanedIdentifiers).toContain('Incident 42 in #release-ops: missing .env.local on host (status 200).')
  expect(cleanedIdentifiers).toContain('<https://status.example.org/incidents/42>')
  expect(cleanedIdentifiers).not.toContain('padding: 8px')

  const htmlWithRealProse = [
    '<!DOCTYPE HTML><html><head><style>a:hover { color: #08c; }</style></head>',
    '<body><p>A payment of $49.00 failed. We&#39;re unable to renew &amp; need action.</p>',
    '<p>Encoded angle &lt;script&gt; and &#60;img&#62; and &#x3c;svg&#x3e; stay escaped.</p></body></html>',
  ].join('\n')
  const cleanedProse = normalizeAlertInputText(htmlWithRealProse, identity)
  expect(cleanedProse).toContain("A payment of $49.00 failed. We're unable to renew & need action.")
  expect(cleanedProse).toContain('Encoded angle &lt;script&gt; and &#60;img&#62; and &#x3c;svg&#x3e; stay escaped.')
  expect(cleanedProse).not.toContain('<script>')
  expect(cleanedProse).not.toContain('<img>')
  expect(cleanedProse).not.toContain('<svg>')

  // Plain text JSON / code / numbers / #channel / .name are never treated as HTML CSS boilerplate
  const plainCode = 'Build 96 error in #ops-alerts (.env.local): config { font-family: "mono" } — We&#39;re blocked.'
  expect(normalizeAlertInputText(plainCode, identity)).toBe(
    'Build 96 error in #ops-alerts (.env.local): config { font-family: "mono" } — We\'re blocked.',
  )

  // Broker projection strips large <style> boilerplate BEFORE 4096-byte truncation while keeping redaction intact
  const projection = createAmbientProjection()
  const binding = {
    accountId: 'mail-1',
    toolName: 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',
    toolVersion: '20251103_00',
    purpose: 'ambient_read' as const,
  }
  projection.register(binding, { bodyText: 'bodyText', subject: 'subject', snippet: 'snippet' })
  const hugeStyle = `<style>${'.cls-x { font-family: Arial, sans-serif; background-color: #ffffff; margin: 0; padding: 0; }\n'.repeat(80)}</style>`
  const [projected] = projection.project(
    binding,
    [{
      bodyText: `<!DOCTYPE html><html><head>${hugeStyle}</head><body><p>Payment of $49.00 failed for invoice INV-88412. Token sk-live-secret1234567890</p></body></html>`,
      subject: '<b>Action Required</b> &amp; Billing',
      snippet: '<p>We&#39;re unable to process your renewal</p>',
    }],
    (text) => text.replaceAll('sk-live-secret1234567890', '[已隐藏]'),
    false,
  )
  expect(projected?.bodyText).toContain('Payment of $49.00 failed for invoice INV-88412.')
  expect(projected?.bodyText).toContain('[已隐藏]')
  expect(projected?.bodyText).not.toContain('sk-live-secret1234567890')
  expect(projected?.bodyText).not.toContain('font-family')
  expect(projected?.subject).toBe('Action Required & Billing')
  expect(projected?.snippet).toBe("We're unable to process your renewal")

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

it('preserves repeat-theme state across judge rejection cooldown, rate limits, maxItems clipping, and chunk failures (B1)', async () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, baseNow - 24 * hour)
  const { grant } = setupApprovedGrant(db, baseNow - 24 * hour)

  // (a) Judge rejection persists seen IDs, resets occurrenceCount to 0, enters 4h cooldown, and stops re-invoking Neon
  let rejectJudgeCalls = 0
  const rejectChannel: AmbientInference = {
    async infer(_tier, prompt, _signal, usage) {
      if (usage.origin === 'ambient_alert_triage') {
        const json = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { items: { slot: number }[] }
        return JSON.stringify({
          candidates: [],
          repeatThemes: [{
            themeKey: 'noisy-digest:weekly',
            themeLabel: 'Weekly noisy digest',
            slots: json.items.map((item) => item.slot),
          }],
        })
      }
      rejectJudgeCalls++
      return JSON.stringify({ alerts: [] })
    },
  }
  const t1 = baseNow - 10 * hour
  await evaluateAmbientAlerts({
    channel: rejectChannel,
    sourceLabel: 'Mail',
    records: [
      { id: 'rej-1', version: 'v1', subject: 'Digest #1', snippet: 'summary', updated: t1 - 20_000 },
      { id: 'rej-2', version: 'v1', subject: 'Digest #2', snippet: 'summary', updated: t1 - 10_000 },
    ],
    activeMemory: [],
    scrub: scrubIdentity,
    now: t1,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(rejectJudgeCalls).toBe(0)

  const t2 = t1 + hour
  const rejectedResult = await evaluateAmbientAlerts({
    channel: rejectChannel,
    sourceLabel: 'Mail',
    records: [{ id: 'rej-3', version: 'v1', subject: 'Digest #3', snippet: 'summary', updated: t2 - 5_000 }],
    activeMemory: [],
    scrub: scrubIdentity,
    now: t2,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(rejectedResult).toEqual([])
  expect(rejectJudgeCalls).toBe(1)
  expect(listActiveRepeatThemes(db, grant.id, t2).find((t) => t.themeKey === 'noisy-digest:weekly')).toMatchObject({
    occurrenceCount: 0,
    lastAlertedAtMs: t2,
    seenObjectIds: ['rej-1', 'rej-2', 'rej-3'],
  })

  // 4th occurrence during 4h cooldown must NOT re-invoke Stage 2 Neon Judge
  const t3 = t2 + hour
  await evaluateAmbientAlerts({
    channel: rejectChannel,
    sourceLabel: 'Mail',
    records: [{ id: 'rej-4', version: 'v1', subject: 'Digest #4', snippet: 'summary', updated: t3 - 5_000 }],
    activeMemory: [],
    scrub: scrubIdentity,
    now: t3,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(rejectJudgeCalls).toBe(1)
  expect(listActiveRepeatThemes(db, grant.id, t3).find((t) => t.themeKey === 'noisy-digest:weekly')).toMatchObject({
    occurrenceCount: 0,
    lastAlertedAtMs: t2,
    seenObjectIds: ['rej-1', 'rej-2', 'rej-3', 'rej-4'],
  })

  // Same-batch burst rejected on first sight still creates row in cooldown
  const firstSightBurst = await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, _prompt, _signal, usage) {
        if (usage.origin === 'ambient_alert_triage') {
          return JSON.stringify({
            candidates: [],
            repeatThemes: [{ themeKey: 'first-sight-noise', themeLabel: 'First sight noise', slots: [0, 1, 2] }],
          })
        }
        return JSON.stringify({ alerts: [] })
      },
    },
    sourceLabel: 'Mail',
    records: [0, 1, 2].map((i) => ({ id: `fs-${i}`, version: 'v1', subject: `Noise ${i}`, snippet: 'noise', updated: t3 - (3 - i) * 1000 })),
    activeMemory: [],
    scrub: scrubIdentity,
    now: t3,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(firstSightBurst).toEqual([])
  expect(listActiveRepeatThemes(db, grant.id, t3).find((t) => t.themeKey === 'first-sight-noise')).toMatchObject({
    occurrenceCount: 0,
    lastAlertedAtMs: t3,
    seenObjectIds: ['fs-0', 'fs-1', 'fs-2'],
  })

  // (b) Rate-limit blocked delivery persists crossing seen IDs and preserves occurrenceCount without cooldown
  const rlChannel: AmbientInference = {
    async infer(_tier, prompt, _signal, usage) {
      if (usage.origin === 'ambient_alert_triage') {
        const json = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { items: { slot: number }[] }
        return JSON.stringify({
          candidates: [],
          repeatThemes: [{
            themeKey: 'rate-limited-theme',
            themeLabel: 'Rate limited errors',
            slots: json.items.map((item) => item.slot),
          }],
        })
      }
      const json = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as {
        items: { slot: number; repeatContext?: { priorOccurrences: number; totalOccurrences: number } }[]
      }
      const first = json.items[0]!
      return JSON.stringify({
        alerts: [{
          slot: first.slot,
          urgency: 'medium',
          title: `Error burst (${first.repeatContext?.totalOccurrences ?? 0})`,
          summary: `Prior ${first.repeatContext?.priorOccurrences ?? 0}, total ${first.repeatContext?.totalOccurrences ?? 0}.`,
        }],
      })
    },
  }
  await evaluateAmbientAlerts({
    channel: rlChannel,
    sourceLabel: 'Mail',
    records: [
      { id: 'rl-1', version: 'v1', subject: 'Err #1', snippet: 'fail', updated: t1 - 20_000 },
      { id: 'rl-2', version: 'v1', subject: 'Err #2', snippet: 'fail', updated: t1 - 10_000 },
    ],
    activeMemory: [],
    scrub: scrubIdentity,
    now: t1,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  const rlAlerts = await evaluateAmbientAlerts({
    channel: rlChannel,
    sourceLabel: 'Mail',
    records: [{ id: 'rl-3', version: 'v1', subject: 'Err #3', snippet: 'fail', updated: t2 - 5_000 }],
    activeMemory: [],
    scrub: scrubIdentity,
    now: t2,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(rlAlerts).toHaveLength(1)
  const blockedMsg = transaction(db, () => recordAmbientAlertInTransaction(db, {
    grant,
    sessionId,
    items: rlAlerts,
    now: t2,
    sourceLabel: 'Mail',
    maxPerGrantPerDay: 0,
    formatText: (items) => formatAmbientAlertsMessage('Mail', items, 'zh-CN'),
  }))
  expect(blockedMsg).toBeUndefined()
  expect(listActiveRepeatThemes(db, grant.id, t2).find((t) => t.themeKey === 'rate-limited-theme')).toMatchObject({
    occurrenceCount: 3,
    lastAlertedAtMs: null,
    seenObjectIds: ['rl-1', 'rl-2', 'rl-3'],
  })
  // After rate limit clears, a 4th occurrence cleanly re-triggers with priorOccurrences=3, totalOccurrences=4
  const rlRetryAlerts = await evaluateAmbientAlerts({
    channel: rlChannel,
    sourceLabel: 'Mail',
    records: [{ id: 'rl-4', version: 'v1', subject: 'Err #4', snippet: 'fail', updated: t3 - 5_000 }],
    activeMemory: [],
    scrub: scrubIdentity,
    now: t3,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(rlRetryAlerts).toHaveLength(1)
  expect(rlRetryAlerts[0]?.id).toBe('rl-4')
  expect(rlRetryAlerts[0]?.summary).toContain('Prior 3, total 4.')

  // (c) maxItems clipping preserves both accepted-overflow and skipped-chunk repeat themes without cooldown
  const clipRecords = [
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `imm-${i}`,
      version: 'v1',
      subject: `Immediate ${i}`,
      snippet: 'urgent',
      updated: t3 - (10 - i) * 1000,
    })),
    { id: 'clip-a1', version: 'v1', subject: 'ClipA 1', snippet: 'warn', updated: t3 - 5000 },
    { id: 'clip-a2', version: 'v1', subject: 'ClipA 2', snippet: 'warn', updated: t3 - 4000 },
    { id: 'clip-a3', version: 'v1', subject: 'ClipA 3', snippet: 'warn', updated: t3 - 3000 },
    { id: 'clip-b1', version: 'v1', subject: 'ClipB 1', snippet: 'warn', updated: t3 - 2500 },
    { id: 'clip-b2', version: 'v1', subject: 'ClipB 2', snippet: 'warn', updated: t3 - 2000 },
    { id: 'clip-b3', version: 'v1', subject: 'ClipB 3', snippet: 'warn', updated: t3 - 1500 },
  ]
  const clippedResult = await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, prompt, _signal, usage) {
        if (usage.origin === 'ambient_alert_triage') {
          // 4 immediate candidates + ClipA (in chunk 1, slot 7) + ClipB (in chunk 2, slot 10)
          return JSON.stringify({
            candidates: [0, 1, 2, 3],
            repeatThemes: [
              { themeKey: 'clipped-overflow', themeLabel: 'Clipped in chunk 1', slots: [5, 6, 7] },
              { themeKey: 'clipped-skipped-chunk', themeLabel: 'Skipped in chunk 2', slots: [8, 9, 10] },
            ],
          })
        }
        const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { items: { slot: number }[] }
        return JSON.stringify({
          alerts: parsed.items.map((item) => ({
            slot: item.slot,
            urgency: 'medium',
            title: `Alert ${item.slot}`,
            summary: `Summary ${item.slot}`,
          })),
        })
      },
    },
    sourceLabel: 'Mail',
    records: clipRecords,
    activeMemory: [],
    scrub: scrubIdentity,
    now: t3,
    signal,
    maxItems: 2,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(clippedResult).toHaveLength(2)
  expect(listActiveRepeatThemes(db, grant.id, t3).find((t) => t.themeKey === 'clipped-overflow')).toMatchObject({
    occurrenceCount: 3,
    lastAlertedAtMs: null,
    seenObjectIds: ['clip-a1', 'clip-a2', 'clip-a3'],
  })
  expect(listActiveRepeatThemes(db, grant.id, t3).find((t) => t.themeKey === 'clipped-skipped-chunk')).toMatchObject({
    occurrenceCount: 3,
    lastAlertedAtMs: null,
    seenObjectIds: ['clip-b1', 'clip-b2', 'clip-b3'],
  })

  // (d) Failed Stage 2 chunk leaves repeat-theme DB state untouched so retry on next tick cleanly re-triggers
  let failOnce = true
  const failChannel: AmbientInference = {
    async infer(_tier, prompt, _signal, usage) {
      if (usage.origin === 'ambient_alert_triage') {
        const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { items: { slot: number }[] }
        return JSON.stringify({
          candidates: [],
          repeatThemes: [{
            themeKey: 'chunk-fail-theme',
            themeLabel: 'Chunk failure theme',
            slots: parsed.items.map((item) => item.slot),
          }],
        })
      }
      if (failOnce) {
        failOnce = false
        return 'not-valid-json'
      }
      const parsed = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as { items: { slot: number }[] }
      return JSON.stringify({
        alerts: [{ slot: parsed.items[0]!.slot, urgency: 'medium', title: 'Recovered', summary: 'Retry succeeded.' }],
      })
    },
  }
  await evaluateAmbientAlerts({
    channel: failChannel,
    sourceLabel: 'Mail',
    records: [
      { id: 'cf-1', version: 'v1', subject: 'CF 1', snippet: 'err', updated: t1 - 20_000 },
      { id: 'cf-2', version: 'v1', subject: 'CF 2', snippet: 'err', updated: t1 - 10_000 },
    ],
    activeMemory: [],
    scrub: scrubIdentity,
    now: t1,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  const failedErrors: unknown[] = []
  const failedAttempt = await evaluateAmbientAlerts({
    channel: failChannel,
    sourceLabel: 'Mail',
    records: [{ id: 'cf-3', version: 'v1', subject: 'CF 3', snippet: 'err', updated: t3 - 5_000 }],
    activeMemory: [],
    scrub: scrubIdentity,
    now: t3,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
    onError: (err) => failedErrors.push(err),
  })
  expect(failedAttempt).toEqual([])
  expect(failedErrors).toHaveLength(1)
  expect(listActiveRepeatThemes(db, grant.id, t3).find((t) => t.themeKey === 'chunk-fail-theme')).toMatchObject({
    occurrenceCount: 2,
    lastAlertedAtMs: null,
    seenObjectIds: ['cf-1', 'cf-2'],
  })
  const retrySuccess = await evaluateAmbientAlerts({
    channel: failChannel,
    sourceLabel: 'Mail',
    records: [{ id: 'cf-3', version: 'v1', subject: 'CF 3', snippet: 'err', updated: t3 - 5_000 }],
    activeMemory: [],
    scrub: scrubIdentity,
    now: t3 + 60_000,
    signal,
    repeatThemes: createAmbientRepeatThemePort(db, grant),
  })
  expect(retrySuccess).toHaveLength(1)
  expect(retrySuccess[0]?.id).toBe('cf-3')
})

it('uses rounded UTC hour buckets for recentRepeatThemes.lastSeen so prompt prefix stays cache-stable across ticks', async () => {
  using db = openDatabase(':memory:')
  const { grant } = setupApprovedGrant(db, baseNow - 10 * hour)
  const port = createAmbientRepeatThemePort(db, grant)
  const observedAt = Date.parse('2026-11-24T10:17:45Z')
  port.recordObservations([{
    themeKey: 'cron-warning:sync',
    themeLabel: 'Sync cron warning',
    objectIds: ['cw-1'],
    observedAtMs: observedAt,
  }], observedAt)

  const triagePayloads: string[] = []
  const channel: AmbientInference = {
    async infer(_tier, prompt) {
      triagePayloads.push(prompt.slice(prompt.indexOf('\n') + 1))
      return JSON.stringify({ candidates: [] })
    },
  }

  for (const tickIso of ['2026-11-24T12:05:00Z', '2026-11-24T12:42:00Z']) {
    const tickNow = Date.parse(tickIso)
    await evaluateAmbientAlerts({
      channel,
      sourceLabel: 'Mail',
      records: [{ id: `probe-${tickIso}`, version: 'v1', subject: 'Probe', snippet: 'info', updated: tickNow - 1000 }],
      activeMemory: [],
      scrub: scrubIdentity,
      now: tickNow,
      signal,
      repeatThemes: port,
    })
  }

  expect(triagePayloads).toHaveLength(2)
  const firstPrefix = triagePayloads[0]!.slice(0, triagePayloads[0]!.indexOf('"currentTime"'))
  const secondPrefix = triagePayloads[1]!.slice(0, triagePayloads[1]!.indexOf('"currentTime"'))
  expect(firstPrefix).toBe(secondPrefix)

  const parsed = JSON.parse(triagePayloads[0]!) as { recentRepeatThemes: { themeKey: string; lastSeen: string }[] }
  expect(parsed.recentRepeatThemes).toHaveLength(1)
  expect(parsed.recentRepeatThemes[0]!.lastSeen).toBe('2026-11-24T10:00Z')
  expect(parsed.recentRepeatThemes[0]!.lastSeen).not.toMatch(/ago/u)
})

it('isolates alerts daily budget lane from radar budget and passes alerts lane from evaluateAmbientAlerts (B3)', async () => {
  using db = openDatabase(':memory:')
  const { grant } = setupApprovedGrant(db, baseNow - hour)

  // Exhaust radar daily inputBytes completely -> radar fails, alerts lane still succeeds
  expect(reserveAmbientBudget(db, baseNow, { inputBytes: 1536 * 1024 }, undefined, 'radar')).toBe(true)
  expect(reserveAmbientBudget(db, baseNow, { inputBytes: 1 }, undefined, 'radar')).toBe(false)
  expect(reserveAmbientBudget(db, baseNow, { inputBytes: 64 * 1024 }, undefined, 'alerts')).toBe(true)

  // Exhaust alerts lane independently -> alerts fails, radar lane still accepts listCalls
  expect(reserveAmbientBudget(db, baseNow, { inputBytes: (768 - 64) * 1024 }, undefined, 'alerts')).toBe(true)
  expect(reserveAmbientBudget(db, baseNow, { inputBytes: 1 }, undefined, 'alerts')).toBe(false)
  expect(reserveAmbientBudget(db, baseNow, { listCalls: 10 }, undefined, 'radar')).toBe(true)

  // reserveAmbientIngest enforces lane isolation under live lease while radar inputBytes is exhausted on baseNow
  const lease = claimAmbientIngest(db, grant, 'live', baseNow)!
  expect(lease).toBeDefined()
  expect(() => reserveAmbientIngest(db, lease, baseNow, { inputBytes: 1 }, 'radar')).toThrow(AmbientBudgetExceeded)
  expect(() => reserveAmbientIngest(db, lease, baseNow, { listCalls: 1 }, 'alerts')).not.toThrow()

  // Backfill cap applies only on radar lane, not alerts lane
  const nextDay = baseNow + 24 * hour
  const backfill = newBackfill('gmail_inbox_sent_v3', nextDay)
  expect(reserveAmbientBudget(db, nextDay, { listCalls: 600 }, undefined, 'radar')).toBe(true)
  expect(reserveAmbientBudget(db, nextDay, { listCalls: 1 }, backfill, 'radar')).toBe(false)
  expect(reserveAmbientBudget(db, nextDay, { listCalls: 1 }, backfill, 'alerts')).toBe(true)
  expect(backfill.budget.listCalls).toBe(0)

  // evaluateAmbientAlerts tags both Stage 1 and Stage 2 reserve calls with lane='alerts'
  const observedLanes: { lane: AmbientBudgetLane | undefined; kind: string }[] = []
  const alerts = await evaluateAmbientAlerts({
    channel: {
      async infer(_tier, _prompt, _signal, usage) {
        if (usage.origin === 'ambient_alert_triage') {
          return JSON.stringify({ candidates: [0] })
        }
        return JSON.stringify({
          alerts: [{ slot: 0, urgency: 'high', title: 'Payment declined', summary: 'Card payment failed.' }],
        })
      },
    },
    sourceLabel: 'Mail',
    records: [{ id: 'lane-1', version: 'v1', subject: 'Payment declined', snippet: 'Your card was declined', updated: baseNow - 1000 }],
    activeMemory: [],
    scrub: scrubIdentity,
    now: baseNow,
    signal,
    reserve: (delta, lane) => {
      observedLanes.push({
        lane,
        kind: delta.hydrogenBatches ? 'triage' : delta.neonItems ? 'judge' : 'bytes',
      })
    },
  })
  expect(alerts).toHaveLength(1)
  expect(observedLanes.length).toBeGreaterThanOrEqual(2)
  expect(observedLanes.every((entry) => entry.lane === 'alerts')).toBe(true)
  expect(observedLanes.some((entry) => entry.kind === 'triage')).toBe(true)
  expect(observedLanes.some((entry) => entry.kind === 'judge')).toBe(true)
})

it('appends grounded verbatim keyFacts cleanly while dropping ungrounded, redacted, duplicate, or unsafe facts', async () => {
  const sourceRecord = {
    id: 'kf-1',
    version: 'v1',
    subject: 'Payment declined for invoice inv-7712',
    snippet: 'Charge of $149.50 failed with code ERR_CARD_DECLINED before deadline 2026-12-01.',
    bodyText: 'Please update billing before 2026-12-01 for CASE-90412. Token sk-live-secret1234567890.',
    updated: baseNow - 60_000,
  }
  const redactSecret = (text: string) => text.replaceAll('sk-live-secret1234567890', '[已隐藏]')
  const scrubSecret = <T>(use: (redact: (text: string) => string) => T) => use(redactSecret)

  const makeChannel = (summary: string, keyFacts: string[]): AmbientInference => ({
    async infer(_tier, _prompt, _signal, usage) {
      if (usage.origin === 'ambient_alert_triage') {
        return JSON.stringify({ candidates: [0] })
      }
      return JSON.stringify({
        alerts: [{
          slot: 0,
          urgency: 'high',
          title: '扣款失败提醒',
          summary,
          keyFacts,
        }],
      })
    },
  })

  // zh-CN: keeps verbatim missing facts (case-insensitive grounded), skips duplicates already in summary, drops hallucinated/secret/markup/unverified URL
  const zhAlerts = await evaluateAmbientAlerts({
    channel: makeChannel('您的 $149.50 扣款失败，请尽快处理。', [
      '$149.50', // already in summary -> skip
      'INV-7712', // grounded case-insensitively -> keep
      'CASE-90412', // grounded -> keep
      'CASE-90412', // duplicate -> skip
      '2026-12-01', // grounded -> keep
      'ERR_CARD_DECLINED', // grounded -> keep
    ]),
    sourceLabel: 'Mail',
    records: [sourceRecord],
    activeMemory: [],
    scrub: scrubSecret,
    now: baseNow,
    signal,
    locale: 'zh-CN',
  })
  expect(zhAlerts).toHaveLength(1)
  expect(zhAlerts[0]!.summary).toBe('您的 $149.50 扣款失败，请尽快处理。\n关键信息：INV-7712；CASE-90412；2026-12-01；ERR_CARD_DECLINED')

  // Security & grounding filter: drops hallucinated, secret-redacted, HTML markup, and unverified external URL
  const filteredAlerts = await evaluateAmbientAlerts({
    channel: makeChannel('Payment failed; please update billing.', [
      'INV-7712',
      'Hallucinated $999.00',
      'sk-live-secret1234567890',
      '<script>alert(1)</script>',
      'Visit https://evil.unverified.example/phish',
    ]),
    sourceLabel: 'Mail',
    records: [sourceRecord],
    activeMemory: [],
    scrub: scrubSecret,
    now: baseNow,
    signal,
    locale: 'en',
  })
  expect(filteredAlerts).toHaveLength(1)
  expect(filteredAlerts[0]!.summary).toBe('Payment failed; please update billing.\nKey facts: INV-7712')
  expect(filteredAlerts[0]!.summary).not.toContain('999.00')
  expect(filteredAlerts[0]!.summary).not.toContain('sk-live')
  expect(filteredAlerts[0]!.summary).not.toContain('[已隐藏]')
  expect(filteredAlerts[0]!.summary).not.toContain('evil.unverified')

  // Length bound: enriched summary never exceeds 900 chars (protocol cap is 1000)
  const longBaseSummary = 'Action needed: '.padEnd(590, 'x')
  const longFact1 = 'FACT_A_'.padEnd(150, '1')
  const longFact2 = 'FACT_B_'.padEnd(150, '2')
  const longFact3 = 'FACT_C_'.padEnd(150, '3')
  const boundedAlerts = await evaluateAmbientAlerts({
    channel: makeChannel(longBaseSummary, [longFact1, longFact2, longFact3]),
    sourceLabel: 'Mail',
    records: [{
      id: 'kf-long',
      version: 'v1',
      subject: 'Long alert',
      snippet: `${longFact1} ${longFact2} ${longFact3}`,
      updated: baseNow - 60_000,
    }],
    activeMemory: [],
    scrub: scrubIdentity,
    now: baseNow,
    signal,
    locale: 'en',
  })
  expect(boundedAlerts).toHaveLength(1)
  expect(boundedAlerts[0]!.summary.length).toBeLessThanOrEqual(900)
  expect(boundedAlerts[0]!.summary).toContain(longFact1)
  expect(boundedAlerts[0]!.summary).not.toContain(longFact3)
})

it('runs stripHtmlCssToText in linear time on adversarial 500KB and uncapped 240KB unclosed-tag payloads without ReDoS', () => {
  // Edge-case structural parity: <header> not eaten by <head>, self-closing <svg/>, uppercase </HEAD >, literal <3>
  const edgeHtml = [
    '<!DOCTYPE html><html><head><title>Hidden</title></HEAD ><body>',
    '<header><h1>System Alert</h1></header>',
    '<svg width="16" height="16"/><p>Keep <3> and <https://status.example.org/ok> intact.</p>',
    '</body></html>',
  ].join('\n')
  const cleanedEdge = stripHtmlCssToText(edgeHtml)
  expect(cleanedEdge).toBe('System Alert\n\nKeep <3> and <https://status.example.org/ok> intact.')

  // 500 KB adversarial payloads (unclosed <head>, <style>, <!--)
  const payloads500k = [
    '<head>'.repeat(85_000),
    '<style>'.repeat(75_000),
    '<!--'.repeat(130_000),
  ]
  const start500k = performance.now()
  for (const payload of payloads500k) {
    expect(stripHtmlCssToText(payload)).toBe('')
  }
  const elapsed500k = performance.now() - start500k
  expect(elapsed500k).toBeLessThan(200)

  // 240 KB adversarial payloads (strictly below 256 KB cap so algorithmic O(n) linearity is directly tested)
  const payloads240k = [
    '<head>'.repeat(40_000),
    '<style>'.repeat(34_000),
    '<script>'.repeat(30_000),
    '<!--'.repeat(60_000),
    '<svg>'.repeat(48_000),
    '<!DOCTYPE '.repeat(24_000),
    '<p '.repeat(80_000) + '>',
    '<html><body>' + '<http://'.repeat(30_000) + '</body></html>',
    '<html><body>' + '-webkit-'.repeat(30_000) + '</body></html>',
    '<html><body>@media ' + ' '.repeat(200_000) + '}</body></html>',
  ]
  const start240k = performance.now()
  for (const payload of payloads240k) {
    stripHtmlCssToText(payload)
  }
  const elapsed240k = performance.now() - start240k
  expect(elapsed240k).toBeLessThan(200)
})
