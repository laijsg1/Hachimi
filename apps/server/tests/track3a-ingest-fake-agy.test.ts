import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AmbientGrant } from '../src/db/ambient.ts'
import type { CapturedAmbientPrivacy } from '../src/db/ambient-patrol-context.ts'
import { appendWatchAnchorBounded } from '../src/db/watch-anchor-merge.ts'
import type { AmbientInference } from '../src/services/ambient-inference.ts'
import { evaluateAmbientAlerts } from '../src/services/ambient-alerts.ts'
import { IngestWorker } from '../src/services/ambient-ingest.ts'
import { readAmbientPrompt } from '../../../tools/fake-agy/src/ambient-scenario.ts'
import { executePrompt } from '../../../tools/fake-agy/src/execute-prompt.ts'
import { memoryReply, memoryReplyStep, readMemoryPrompt } from '../../../tools/fake-agy/src/memory-scenario.ts'
import { readScenario, scenarioSchema } from '../../../tools/fake-agy/src/scenario.ts'
import { createSessionStore } from '../../../tools/fake-agy/src/session-store.ts'

const now = Date.parse('2026-12-18T12:00:00Z')
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
  delete process.env.FAKE_AGY_DUMP
})

function makeGrant(overrides?: Partial<AmbientGrant>): AmbientGrant {
  return {
    id: 'grant-1',
    connectorKind: 'composio',
    accountId: 'acct-1',
    connectedAccountId: 'conn-1',
    label: 'Gmail',
    grantedReadTools: ['GMAIL_FETCH_EMAILS'],
    tools: { GMAIL_FETCH_EMAILS: '1' },
    scope: 'inbox',
    scopeHint: 'inbox',
    grantGeneration: 2,
    cursor: JSON.stringify({ after: now - 60_000, alertAfter: now - 60_000 }),
    scopeStartedAtMs: now - 86_400_000,
    intervalMs: 900_000,
    enabled: true,
    lastSyncAtMs: now - 60_000,
    lastStatus: 'synced',
    canRestrict: false,
    nextLiveAt: null,
    nextBackfillAt: null,
    backfillState: undefined,
    ingestToken: null,
    ingestUntil: null,
    ...overrides,
  }
}

describe('Track 3a Lane 1C: ambient-ingest guarded rewrite, privacy fence & baseline_only', () => {
  it('captures ingestPrivacy, raises preview cap to 1024 B, sets targetWatchIdentity on all merge slots, and attaches anchorRewrite ONLY on eligible direct nominations', async () => {
    const grant = makeGrant()
    const initialPrivacy: CapturedAmbientPrivacy = {
      forgetRevision: 4,
      privacyRevision: 7,
      sweepPrivacyRevision: 9,
    }
    const anchor900 = 'Track upstream compiler release notes. '.repeat(22) + 'Keep watching ABI stabilization.'
    expect(Buffer.byteLength(anchor900, 'utf8')).toBeGreaterThan(400)
    expect(Buffer.byteLength(anchor900, 'utf8')).toBeLessThanOrEqual(1024)

    const anchorOver1024 = 'Long legacy anchor line. '.repeat(50)
    expect(Buffer.byteLength(anchorOver1024, 'utf8')).toBeGreaterThan(1024)

    const anchorRedacted = 'Watch token secret-abc-123 on public repo'

    const clusters = [
      {
        id: 'w-direct',
        title: 'Compiler ABI stabilization',
        anchor: anchor900,
        entityKind: 'repo',
        entityId: 'example-org/compiler',
        queryTemplate: 'github_latest_release',
        resolvedPublicQuery: 'example-org/compiler',
        publicSearchQuery: 'example-org/compiler',
        watchKind: 'unanswered_question',
        grantGeneration: 2,
      },
      {
        id: 'w-partial',
        title: 'Overlong legacy watch',
        anchor: anchorOver1024,
        entityKind: 'topic',
        entityId: 'legacy-topic',
        queryTemplate: 'web_search',
        resolvedPublicQuery: 'legacy topic updates',
        publicSearchQuery: 'legacy topic updates',
        grantGeneration: 2,
      },
      {
        id: 'w-redacted',
        title: 'Redacted anchor watch',
        anchor: anchorRedacted,
        entityKind: 'topic',
        entityId: 'redacted-topic',
        queryTemplate: 'web_search',
        resolvedPublicQuery: 'redacted topic updates',
        publicSearchQuery: 'redacted topic updates',
        grantGeneration: 2,
      },
    ]

    let capturedExtractInput: { existingWatches: Array<{ id: string; anchor: string }> } | undefined
    const channel: AmbientInference = {
      async infer(_tier, prompt, _signal, usage) {
        if (usage.origin === 'ambient_triage') {
          return JSON.stringify({ keep: [0, 1, 2, 3, 4, 5] })
        }
        capturedExtractInput = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)) as typeof capturedExtractInput
        return JSON.stringify({
          watches: [
            // Direct high-confidence nomination with additionalSlots [1]: only slot 0 gets anchorRewrite, BOTH get targetWatchIdentity
            {
              slot: 0,
              additionalSlots: [1],
              kind: 'unanswered_question',
              confidence: 'high',
              entityKind: 'repo',
              title: 'Compiler ABI stabilization',
              mergeIntoWatchId: 'w-direct',
              userContextAnchor: 'Synthesized concise anchor: wait for v2.1 ABI freeze PR.',
              publicSearchQuery: 'example-org/compiler',
            },
            // Inherited follower slot (mergeIntoSlot -> 0): must get targetWatchIdentity, NEVER anchorRewrite
            {
              slot: 2,
              mergeIntoSlot: 0,
              kind: 'unanswered_question',
              confidence: 'high',
              entityKind: 'repo',
              title: 'Compiler ABI follower',
              userContextAnchor: 'Follow-up benchmark thread on compiler ABI.',
              publicSearchQuery: 'example-org/compiler',
            },
            // Partial preview (>1024 B): targetWatchIdentity present, anchorRewrite omitted
            {
              slot: 3,
              kind: 'unanswered_question',
              confidence: 'high',
              entityKind: 'topic',
              title: 'Overlong legacy watch',
              mergeIntoWatchId: 'w-partial',
              userContextAnchor: 'Updated note on legacy topic.',
              publicSearchQuery: 'legacy topic updates',
            },
            // Redacted preview mismatch: targetWatchIdentity present, anchorRewrite omitted
            {
              slot: 4,
              kind: 'unanswered_question',
              confidence: 'high',
              entityKind: 'topic',
              title: 'Redacted anchor watch',
              mergeIntoWatchId: 'w-redacted',
              userContextAnchor: 'Updated note without secret.',
              publicSearchQuery: 'redacted topic updates',
            },
            // Tainted new watch (injectionSuspected: true): tainted: true, pending_approval, baseline_only
            {
              slot: 5,
              kind: 'pain_point_watch',
              confidence: 'high',
              injectionSuspected: true,
              entityKind: 'topic',
              title: 'Suspicious external discussion',
              userContextAnchor: 'Genuine concern despite embedded injection.',
              publicSearchQuery: 'quic migration status',
            },
          ],
        })
      },
    }

    const rows = [0, 1, 2, 3, 4, 5].map((i) => ({
      id: `obj-${i}`,
      subject: `Subject ${i}`,
      snippet: `Snippet ${i}`,
      updatedAt: new Date(now - 10_000 + i * 1000).toISOString(),
    }))

    const worker = new IngestWorker(async () => ({ rows, timestamp: Date.parse }), {
      channel,
      memory: () => [],
      scrub: (use) => use((text) => text.replace('secret-abc-123', '[已隐藏]')),
      clusters: () => clusters,
      privacyRevision: () => initialPrivacy,
    })

    const page = await worker.collect(grant, now, new AbortController().signal, () => {})
    expect(page.ingestPrivacy).toEqual(initialPrivacy)

    // 900 B anchor passed unclipped (>400 B), >1024 B anchor clamped cleanly at <=1024 B
    const directPreview = capturedExtractInput?.existingWatches.find((w) => w.id === 'w-direct')
    const partialPreview = capturedExtractInput?.existingWatches.find((w) => w.id === 'w-partial')
    expect(directPreview?.anchor).toBe(anchor900)
    expect(Buffer.byteLength(partialPreview!.anchor, 'utf8')).toBeLessThanOrEqual(1024)

    const byId = new Map(page.objects.map((o) => [o.id, o]))
    // All connector objects stay baseline_only
    for (const obj of page.objects) {
      expect(obj.firstPollPolicy).toBe('baseline_only')
    }

    // Slot 0: direct nomination -> has targetWatchIdentity AND anchorRewrite
    expect(byId.get('obj-0')?.targetWatchIdentity).toEqual({
      entityKind: 'repo',
      entityId: 'example-org/compiler',
      queryTemplate: 'github_latest_release',
      resolvedPublicQuery: 'example-org/compiler',
      publicSearchQuery: 'example-org/compiler',
      watchKind: 'unanswered_question',
    })
    expect(byId.get('obj-0')?.anchorRewrite).toEqual({
      targetWatchId: 'w-direct',
      expectedPriorAnchor: anchor900,
      expectedIdentity: byId.get('obj-0')?.targetWatchIdentity,
      expectedGrantGeneration: 2,
      capturedPrivacy: initialPrivacy,
      directModelNomination: true,
    })

    // Slot 1: additionalSlot on direct nomination -> has targetWatchIdentity, NO anchorRewrite
    expect(byId.get('obj-1')?.mergeIntoWatchId).toBe('w-direct')
    expect(byId.get('obj-1')?.targetWatchIdentity).toEqual(byId.get('obj-0')?.targetWatchIdentity)
    expect(byId.get('obj-1')?.anchorRewrite).toBeUndefined()

    // Slot 2: inherited follower via mergeIntoSlot -> has targetWatchIdentity, NO anchorRewrite
    expect(byId.get('obj-2')?.mergeIntoWatchId).toBe('w-direct')
    expect(byId.get('obj-2')?.targetWatchIdentity).toEqual(byId.get('obj-0')?.targetWatchIdentity)
    expect(byId.get('obj-2')?.anchorRewrite).toBeUndefined()

    // Slot 3 & 4: partial / redacted previews -> have targetWatchIdentity, NO anchorRewrite
    expect(byId.get('obj-3')?.targetWatchIdentity?.entityId).toBe('legacy-topic')
    expect(byId.get('obj-3')?.anchorRewrite).toBeUndefined()
    expect(byId.get('obj-4')?.targetWatchIdentity?.entityId).toBe('redacted-topic')
    expect(byId.get('obj-4')?.anchorRewrite).toBeUndefined()

    // Slot 5: tainted propagation
    expect(byId.get('obj-5')?.tainted).toBe(true)
    expect(byId.get('obj-5')?.question?.approvalStatus).toBe('pending_approval')
    expect(byId.get('obj-0')?.tainted).toBeUndefined()

    // Backfill window() also attaches ingestPrivacy
    const backfillPage = await worker.window(
      grant,
      { after: now - 20_000, until: now, historical: true },
      now,
      new AbortController().signal,
      () => {},
    )
    expect(backfillPage.ingestPrivacy).toEqual(initialPrivacy)
  })

  it('fails closed with ambient_ingest_privacy_stale when privacy drifts mid-queue during radar extraction or connector alerts even if channel swallows beforePrompt', async () => {
    const grant = makeGrant()
    let privacy: CapturedAmbientPrivacy = { forgetRevision: 1, privacyRevision: 1, sweepPrivacyRevision: 1 }

    // 1. Radar extraction mid-queue drift where ModelTierChannel swallows beforePrompt throw and returns undefined
    const swallowedExtractChannel: AmbientInference = {
      async infer(_tier, _prompt, _signal, usage, _lane, options) {
        if (usage.origin === 'ambient_triage') {
          return JSON.stringify({ keep: [0] })
        }
        // Simulate privacy drift while queued in neon queue, then ACP swallows beforePrompt throw -> returns undefined
        privacy = { forgetRevision: 2, privacyRevision: 1, sweepPrivacyRevision: 1 }
        try {
          options?.beforePrompt?.()
        } catch {
          return undefined
        }
        return undefined
      },
    }

    const radarWorker = new IngestWorker(
      async () => ({
        rows: [{ id: 'rec-1', subject: 'Public RFC', snippet: 'Tracking spec draft', updatedAt: new Date(now - 5000).toISOString() }],
        timestamp: Date.parse,
      }),
      {
        channel: swallowedExtractChannel,
        memory: () => [],
        scrub: (use) => use((s) => s),
        privacyRevision: () => privacy,
      },
    )

    await expect(
      radarWorker.collect(grant, now, new AbortController().signal, () => {}),
    ).rejects.toThrow('ambient_ingest_privacy_stale')

    // 2. Connector alert mid-queue drift where channel swallows beforePrompt throw and returns undefined
    privacy = { forgetRevision: 1, privacyRevision: 1, sweepPrivacyRevision: 1 }
    const alertErrors: unknown[] = []
    const swallowedAlertChannel: AmbientInference = {
      async infer(_tier, _prompt, _signal, usage, _lane, options) {
        if (usage.origin === 'ambient_alert_triage') {
          privacy = { forgetRevision: 1, privacyRevision: 2, sweepPrivacyRevision: 1 }
          try {
            options?.beforePrompt?.()
          } catch {
            return undefined
          }
        }
        return undefined
      },
    }

    const alertWorker = new IngestWorker(
      async () => ({
        rows: [],
        timestamp: Date.parse,
        alertRecords: () => [{
          id: 'alert-1',
          version: 'v1',
          subject: 'Urgent production incident',
          snippet: 'Database failover required now',
          updated: now - 5000,
          direction: 'inbound' as const,
        }],
      }),
      {
        channel: swallowedAlertChannel,
        memory: () => [],
        scrub: (use) => use((s) => s),
        privacyRevision: () => privacy,
        alerts: {
          sourceLabel: () => 'Gmail',
          onError: (_grant, err) => alertErrors.push(err),
        },
      },
    )

    await expect(
      alertWorker.collect(grant, now, new AbortController().signal, () => {}, undefined, { alertOnly: true }),
    ).rejects.toThrow('ambient_ingest_privacy_stale')
    expect(alertErrors).toEqual([])

    // 3. Direct evaluateAmbientAlerts with beforePrompt drifting mid-queue surfaces stale error cleanly without retrying or returning stale alerts
    const directErrors: unknown[] = []
    let triageCalls = 0
    let directStale = false
    const directRes = await evaluateAmbientAlerts({
      channel: {
        async infer(_tier, _prompt, _signal, _usage, _lane, options) {
          triageCalls++
          directStale = true
          try {
            options?.beforePrompt?.()
          } catch {
            return undefined
          }
          return JSON.stringify({ candidates: [0] })
        },
      },
      sourceLabel: 'Gmail',
      records: [{
        id: 'alert-direct-1',
        version: 'v1',
        subject: 'Account suspension notice',
        snippet: 'Action required immediately',
        updated: now - 2000,
      }],
      activeMemory: [],
      scrub: (use) => use((s) => s),
      now,
      signal: new AbortController().signal,
      beforePrompt: () => {
        if (directStale) throw new Error('ambient_ingest_privacy_stale')
      },
      onError: (err) => directErrors.push(err),
    })
    expect(directRes).toEqual([])
    expect(triageCalls).toBe(1)
    expect(directErrors.map((e) => (e as Error).message)).toEqual(['ambient_ingest_privacy_stale'])
  })

  it('populates knownWatchIdentities on AmbientPage, preserves >1024 B multiline incoming anchor without pre-clamping, and prioritizes privacy drift over malformed output errors', async () => {
    const grant = makeGrant()
    const initialPrivacy: CapturedAmbientPrivacy = { forgetRevision: 3, privacyRevision: 5, sweepPrivacyRevision: 8 }
    const clusters = [
      {
        id: 'w-implicit',
        title: 'Existing implicit target',
        anchor: 'Line A existing prior context.',
        entityKind: 'repo',
        entityId: 'org/repo',
        queryTemplate: 'github_latest_release',
        resolvedPublicQuery: 'org/repo',
        publicSearchQuery: 'org/repo',
        grantGeneration: 2,
      },
    ]

    const multilineAnchor = [
      'Older prefix evidence line '.repeat(40).trim(),
      'Newest critical requirement line: alert only on v3.0.0 ABI break',
    ].join('\n')
    expect(Buffer.byteLength(multilineAnchor, 'utf8')).toBeGreaterThan(1024)

    const worker = new IngestWorker(
      async () => ({
        rows: [{ id: 'obj-imp', subject: 'Release prep', snippet: 'v3.0.0 ABI', updatedAt: new Date(now - 5000).toISOString() }],
        timestamp: Date.parse,
      }),
      {
        channel: {
          async infer(_tier, _prompt, _signal, usage) {
            if (usage.origin === 'ambient_triage') return JSON.stringify({ keep: [0] })
            // Emit watch WITHOUT mergeIntoWatchId (implicit reconciliation) and >1024 B multiline anchor
            return JSON.stringify({
              watches: [{
                slot: 0,
                kind: 'unanswered_question',
                confidence: 'high',
                entityKind: 'repo',
                title: 'Existing implicit target',
                userContextAnchor: multilineAnchor,
                publicSearchQuery: 'org/repo',
              }],
            })
          },
        },
        memory: () => [],
        scrub: (use) => use((s) => s),
        clusters: () => clusters,
        privacyRevision: () => initialPrivacy,
      },
    )

    const page = await worker.collect(grant, now, new AbortController().signal, () => {})
    const knownIdentities = (page as { knownWatchIdentities?: ReadonlyMap<string, unknown> }).knownWatchIdentities
    expect(knownIdentities?.get('w-implicit')).toEqual({
      entityKind: 'repo',
      entityId: 'org/repo',
      queryTemplate: 'github_latest_release',
      resolvedPublicQuery: 'org/repo',
      publicSearchQuery: 'org/repo',
    })

    // Incoming >1024 B multiline anchor was NOT prefix-clamped before appendWatchAnchorBounded
    const emittedAnchor = page.objects[0]!.question!.userContextAnchor
    expect(Buffer.byteLength(emittedAnchor, 'utf8')).toBeGreaterThan(1024)
    expect(emittedAnchor).toContain('Newest critical requirement line: alert only on v3.0.0 ABI break')
    const merged = appendWatchAnchorBounded('Line A existing prior context.', emittedAnchor)
    expect(Buffer.byteLength(merged, 'utf8')).toBeLessThanOrEqual(1024)
    expect(merged).toContain('Newest critical requirement line: alert only on v3.0.0 ABI break')

    // Backfill window() also carries knownWatchIdentities
    const bfPage = await worker.window(grant, { after: now - 10_000, until: now, historical: true }, now, new AbortController().signal, () => {})
    expect(bfPage.knownWatchIdentities?.get('w-implicit')).toEqual(knownIdentities?.get('w-implicit'))

    // Post-dispatch privacy drift followed by malformed model reply (both radar & alerts) MUST throw ambient_ingest_privacy_stale
    let driftedPrivacy: CapturedAmbientPrivacy = { ...initialPrivacy }
    const driftMalformedWorker = new IngestWorker(
      async () => ({
        rows: [{ id: 'obj-mal', subject: 'Spec', snippet: 'Draft', updatedAt: new Date(now - 2000).toISOString() }],
        timestamp: Date.parse,
        alertRecords: () => [{
          id: 'al-mal',
          version: 'v1',
          subject: 'Urgent outage',
          snippet: 'Check immediately',
          updated: now - 2000,
          direction: 'inbound' as const,
        }],
      }),
      {
        channel: {
          async infer(_tier, _prompt, _signal, usage, _lane, options) {
            // beforePrompt runs cleanly BEFORE drift; then privacy drifts AFTER dispatch and model returns malformed JSON!
            options?.beforePrompt?.()
            if (usage.origin === 'ambient_triage') return JSON.stringify({ keep: [0] })
            driftedPrivacy = { ...initialPrivacy, forgetRevision: initialPrivacy.forgetRevision + 1 }
            return 'not valid json {{{'
          },
        },
        memory: () => [],
        scrub: (use) => use((s) => s),
        privacyRevision: () => driftedPrivacy,
      },
    )
    await expect(
      driftMalformedWorker.collect(grant, now, new AbortController().signal, () => {}),
    ).rejects.toThrow('ambient_ingest_privacy_stale')

    // Same post-dispatch drift + malformed alert JSON during alert evaluation
    driftedPrivacy = { ...initialPrivacy }
    const alertErrorCalls: unknown[] = []
    const driftAlertMalformedWorker = new IngestWorker(
      async () => ({
        rows: [],
        timestamp: Date.parse,
        alertRecords: () => [{
          id: 'al-mal-2',
          version: 'v1',
          subject: 'Urgent billing failure',
          snippet: 'Payment failed',
          updated: now - 2000,
          direction: 'inbound' as const,
        }],
      }),
      {
        channel: {
          async infer(_tier, _prompt, _signal, _usage, _lane, options) {
            options?.beforePrompt?.()
            driftedPrivacy = { ...initialPrivacy, sweepPrivacyRevision: initialPrivacy.sweepPrivacyRevision + 1 }
            return 'malformed json'
          },
        },
        memory: () => [],
        scrub: (use) => use((s) => s),
        privacyRevision: () => driftedPrivacy,
        alerts: {
          sourceLabel: () => 'Gmail',
          onError: (_g, err) => alertErrorCalls.push(err),
        },
      },
    )
    await expect(
      driftAlertMalformedWorker.collect(grant, now, new AbortController().signal, () => {}, undefined, { alertOnly: true }),
    ).rejects.toThrow('ambient_ingest_privacy_stale')
    expect(alertErrorCalls).toEqual([])
  })
})

describe('Track 3a Lane 1C: fake-agy ambient & fast/slow radar prompt support', () => {
  it('parses optional firstPollCheck and priorAlerts on AMBIENT_SURPRISE while staying backward-compatible', () => {
    const legacy = readAmbientPrompt('AMBIENT_SURPRISE\n' + JSON.stringify({
      previousSnapshot: { version: 'v1', text: 'Old release v1' },
      newPublicSnapshot: { version: 'v2', text: 'New release v2' },
      userContextAnchor: 'Track compiler release',
    }))
    expect(legacy).toMatchObject({ channel: 'AMBIENT_SURPRISE', current: 'New release v2' })
    expect(legacy).not.toHaveProperty('firstPollCheck')
    expect(legacy).not.toHaveProperty('priorAlerts')

    const enhanced = readAmbientPrompt('AMBIENT_SURPRISE\n' + JSON.stringify({
      newPublicSnapshot: { version: 'v1', text: 'Release v2.0.0 shipped today' },
      userContextAnchor: 'Alert on v2.0.0',
      firstPollCheck: true,
      priorAlerts: [
        { date: '2026-12-17', summary: 'RC2 published with ABI fix', userFollowedUp: false },
      ],
    }))
    expect(enhanced).toMatchObject({
      channel: 'AMBIENT_SURPRISE',
      current: 'Release v2.0.0 shipped today',
      firstPollCheck: true,
      priorAlerts: [{ date: '2026-12-17', summary: 'RC2 published with ABI fix', userFollowedUp: false }],
    })
  })

  it('parses CHAT_FAST_RADAR_GATE / EXTRACT with userText, resolves watch_match:/watch_index: IDs, and avoids .memory dump pollution', async () => {
    const gateInput = readMemoryPrompt('CHAT_FAST_RADAR_GATE\nCheck window\n' + JSON.stringify({
      messages: [
        { id: 'm1', human: '帮我盯着 sqlite-vec 新版本' },
        { id: 'm2', human: '有 breaking change 再提醒我' },
      ],
      existingWatches: [{ id: 'w-sqlite', title: 'sqlite-vec release', entityId: 'asg017/sqlite-vec', publicSearchQuery: 'asg017/sqlite-vec' }],
    }))!
    expect(gateInput.channel).toBe('chat_fast_radar_gate')
    expect(gateInput.userText).toBe('帮我盯着 sqlite-vec 新版本\n有 breaking change 再提醒我')
    expect(memoryReply(gateInput)).toEqual({ decision: 'skip' })
    expect(memoryReply(gateInput, memoryReplyStep.parse({ type: 'memory_reply', decision: 'extract' }))).toEqual({
      decision: 'extract',
    })

    const extractInput = readMemoryPrompt('CHAT_FAST_RADAR_EXTRACT\nExtract watches\n' + JSON.stringify({
      messages: [{ id: 'm1', human: '继续跟踪 sqlite-vec 并把 WebGPU 那个关掉' }],
      existingWatches: [
        { id: 'w-sqlite-real', title: 'sqlite-vec release', entityId: 'asg017/sqlite-vec', publicSearchQuery: 'asg017/sqlite-vec' },
        { id: 'w-webgpu-real', title: 'WebGPU spec', entityId: 'gpuweb/gpuweb', publicSearchQuery: 'gpuweb/gpuweb' },
      ],
    }))!
    expect(extractInput.channel).toBe('chat_fast_radar_extract')
    expect(extractInput.userText).toBe('继续跟踪 sqlite-vec 并把 WebGPU 那个关掉')
    expect(memoryReply(extractInput, memoryReplyStep.parse({
      type: 'memory_reply',
      watches: [{
        topicKey: 'sqlite-vec',
        title: 'sqlite-vec',
        anchor: 'Alert on release',
        entityKind: 'repo',
        publicSearchQuery: 'asg017/sqlite-vec',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: ['m1'],
        mergeIntoWatchId: 'watch_match:sqlite-vec',
        linkToWatchId: 'watch_index:1',
      }],
      resolutions: [{ watchId: 'watch_index:1', basis: 'explicit_resolution', evidenceMessageIds: ['m1'] }],
    }))).toEqual({
      watches: [{
        topicKey: 'sqlite-vec',
        title: 'sqlite-vec',
        anchor: 'Alert on release',
        entityKind: 'repo',
        publicSearchQuery: 'asg017/sqlite-vec',
        basis: 'explicit_tracking_request',
        evidenceMessageIds: ['m1'],
        mergeIntoWatchId: 'w-sqlite-real',
        linkToWatchId: 'w-webgpu-real',
      }],
      resolutions: [{ watchId: 'w-webgpu-real', basis: 'explicit_resolution', evidenceMessageIds: ['m1'] }],
    })

    // CHAT_RADAR_DREAM resolves watch_match:/watch_index: and preserves checkFirstPoll
    const dreamInput = readMemoryPrompt('CHAT_RADAR_DREAM\n' + JSON.stringify({
      sessions: [{ sessionId: 's1', messages: [{ human: 'Track WebGPU and merge sqlite' }] }],
      existingWatches: [{ id: 'w-sqlite-real', title: 'sqlite-vec', anchor: 'v1' }],
    }))!
    expect(memoryReply(dreamInput, memoryReplyStep.parse({
      type: 'memory_reply',
      candidateUpserts: [{
        topicKey: 'sqlite',
        checkFirstPoll: true,
        mergeIntoWatchId: 'watch_match:sqlite',
      }],
      resolutions: [{ watchId: 'watch_index:0', basis: 'explicit_resolution', evidenceMessageIds: ['m1'] }],
    }))).toEqual({
      candidateUpserts: [{
        topicKey: 'sqlite',
        checkFirstPoll: true,
        mergeIntoWatchId: 'w-sqlite-real',
      }],
      resolutions: [{ watchId: 'w-sqlite-real', basis: 'explicit_resolution', evidenceMessageIds: ['m1'] }],
    })

    // executePrompt handles CHAT_FAST_RADAR_GATE early without writing .memory dump
    const dir = mkdtempSync(join(tmpdir(), 'hch-fake-agy-fast-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const dumpPath = join(dir, 'dump')
    process.env.FAKE_AGY_DUMP = dumpPath
    const scenario = await readScenario(undefined, JSON.stringify({ steps: [] }), false)
    const sessions = createSessionStore(() => scenario, false, true, join(dir, '.gemini'))
    const sent: string[] = []
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      sent.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    try {
      await sessions.open(1, 'session/new', { cwd: dir, mcpServers: [] }, () => false)
      const sessionId = [...sessions.keys()][0]!
      const session = sessions.get(sessionId)!
      await executePrompt(
        {
          scenario,
          sessions,
          active: new Map(),
          requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        },
        2,
        sessionId,
        [{ type: 'text', text: 'CHAT_FAST_RADAR_GATE\n' + JSON.stringify({ messages: [{ human: 'hello' }] }) }],
        session,
      )
      const chunks = sent.join('')
      expect(chunks).toContain('\\"decision\\":\\"skip\\"')
      expect(readFileSync(dumpPath + '.prompts', 'utf8')).toContain(sessionId)
      expect(() => readFileSync(dumpPath + '.memory.prompts', 'utf8')).toThrow()
    } finally {
      writeSpy.mockRestore()
    }
  })

  it('executes positive chat_fast_radar_gate -> chat_fast_radar_extract scenario variants through scenarioSchema and executePrompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hch-fake-agy-fast-pos-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const scenario = scenarioSchema.parse({
      variants: [
        {
          channel: 'chat_fast_radar_gate',
          contains: 'sqlite-vec',
          steps: [{ type: 'memory_reply', decision: 'extract' }],
        },
        {
          channel: 'chat_fast_radar_extract',
          contains: 'sqlite-vec',
          steps: [{
            type: 'memory_reply',
            watches: [{
              topicKey: 'sqlite-vec-release',
              title: 'sqlite-vec',
              anchor: 'Alert on ABI-breaking release',
              entityKind: 'repo',
              publicSearchQuery: 'asg017/sqlite-vec',
              basis: 'explicit_tracking_request',
              evidenceMessageIds: ['m1'],
              mergeIntoWatchId: 'watch_match:sqlite-vec',
              checkFirstPoll: true,
            }],
          }],
        },
      ],
      steps: [],
    })

    const sessions = createSessionStore(() => scenario, false, true, join(dir, '.gemini'))
    const sent: string[] = []
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      sent.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    try {
      await sessions.open(1, 'session/new', { cwd: dir, mcpServers: [] }, () => false)
      const sessionId = [...sessions.keys()][0]!
      const session = sessions.get(sessionId)!
      const payload = JSON.stringify({
        messages: [{ id: 'm1', human: '帮我盯一下 sqlite-vec 新版' }],
        existingWatches: [{ id: 'w-sqlite-real', title: 'sqlite-vec watch', publicSearchQuery: 'asg017/sqlite-vec' }],
      })

      await executePrompt(
        { scenario, sessions, active: new Map(), requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
        2,
        sessionId,
        [{ type: 'text', text: 'CHAT_FAST_RADAR_GATE\n' + payload }],
        session,
      )
      await executePrompt(
        { scenario, sessions, active: new Map(), requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) },
        3,
        sessionId,
        [{ type: 'text', text: 'CHAT_FAST_RADAR_EXTRACT\n' + payload }],
        session,
      )

      const wire = sent.join('')
      expect(wire).toContain('\\"decision\\":\\"extract\\"')
      expect(wire).toContain('\\"mergeIntoWatchId\\":\\"w-sqlite-real\\"')
      expect(wire).toContain('\\"checkFirstPoll\\":true')
    } finally {
      writeSpy.mockRestore()
    }
  })
})
