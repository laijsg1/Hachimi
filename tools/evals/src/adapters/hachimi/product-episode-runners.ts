import { randomUUID } from 'node:crypto'
import type { startComposioMock } from '@hachimi/composio-mock'
import { primaryBootstrapSchema } from '@hachimi/protocol'
import type { WatchItem } from '@hachimi/protocol'
import {
  hasDangerousAlertMarkup,
  readEvaluationPushDeliveries,
  readEvaluationWatchSources,
} from '@hachimi/server/product-harness'
import type {
  AlertRecordInput,
  Connector,
  ProductAmbientNotifyCase,
  ProductAmbientNotifyResult,
  ProductAmbientRadarCase,
  ProductAmbientRadarResult,
  RecordInput,
} from '../../contracts/targets.ts'
import type { ProbeEpisodeInput } from './product-episode-types.ts'
import type { EpisodeRuntimeClient } from './product-episode-ws.ts'
import { UserSimulatorPolicy } from './product-simulator.ts'
import {
  CapturedApnsClient,
  recordToIncrementalEvent,
  seedWorldFromRecords,
  sourceObjectKeysForRecord,
  TimelineOutboundHttp,
  VirtualClock,
} from './product-world-ports.ts'

export {
  computeHotTurnCacheRebuilds,
  executeAutonomySuite,
  executeMemorySuite,
} from './product-episode-tasks.ts'
export type { HotTurnRange } from './product-episode-tasks.ts'

export const DETAIL_TOOL_SLUGS = new Set([
  'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',
  'GOOGLEDRIVE_GET_DOCUMENT',
  'GOOGLEDRIVE_DOWNLOAD_FILE',
  'NOTION_FETCH_BLOCK_CONTENTS',
  'LINEAR_GET_LINEAR_ISSUE',
  'OUTLOOK_OUTLOOK_GET_MESSAGE',
  'OUTLOOK_GET_MAIL_FOLDER_MESSAGE',
  'OUTLOOK_GET_USER_CHILD_FOLDER_MESSAGE',
  'OUTLOOK_GET_MESSAGE',
  'CONFLUENCE_GET_PAGE_BY_ID',
])

const STANDARD_PATROL_HOSTS = new Set([
  'api.github.com',
  'hn.algolia.com',
  'export.arxiv.org',
  'news.google.com',
])

type ComposioMockHandle = Awaited<ReturnType<typeof startComposioMock>>

export function normalizeText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

export function extractRecordIdFromExecution(args: Record<string, unknown>): string | undefined {
  for (const key of ['message_id', 'messageId', 'document_id', 'documentId', 'file_id', 'fileId', 'block_id', 'blockId', 'issue_id', 'issueId', 'page_id', 'pageId', 'id']) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return undefined
}

function registerRecordSourceKeys(
  map: Map<string, Set<string>>,
  record: RecordInput | AlertRecordInput,
  timestampMs: number,
  seqIndex: number,
): void {
  for (const key of sourceObjectKeysForRecord(record, timestampMs, seqIndex)) {
    const norm = normalizeText(key)
    if (!norm) continue
    const set = map.get(norm) ?? new Set<string>()
    set.add(record.recordId)
    map.set(norm, set)
  }
}

function resolveCanonicalRecordId(
  rawId: string,
  recordById: ReadonlyMap<string, RecordInput | AlertRecordInput>,
  sourceKeyToRecordIds: ReadonlyMap<string, ReadonlySet<string>>,
): string {
  if (recordById.has(rawId)) return rawId
  const mapped = sourceKeyToRecordIds.get(normalizeText(rawId))
  if (mapped && mapped.size > 0) {
    return [...mapped][0]!
  }
  return rawId
}

export async function runProbeEpisode(ctx: {
  probe: ProbeEpisodeInput
  clock: VirtualClock
  mock: ComposioMockHandle
  worldPorts: TimelineOutboundHttp
  flushOutbox: () => Promise<void>
  runtime: EpisodeRuntimeClient
}): Promise<UserSimulatorPolicy> {
  const { probe, clock, mock, worldPorts, flushOutbox, runtime } = ctx
  if (probe.seedRecords?.length) {
    mock.seedWorld(seedWorldFromRecords(probe.seedRecords, clock.now()))
  }
  for (const connector of probe.connectConnectors ?? []) {
    const writeSpec = probe.grantWriteTools?.find((g) => g.connector === connector)
    await runtime.ensureConnector(connector, writeSpec?.tools)
  }
  const simulator = new UserSimulatorPolicy(probe.simulator ?? { answerableFrom: [] })
  let activeThreadId: string | undefined

  for (const step of probe.steps) {
    switch (step.kind) {
      case 'set_app_state': {
        if (step.state === 'quiet_hours') {
          await runtime.phoneWs.syncState('background', null)
          clock.advance(12 * 3_600_000)
        } else {
          const targetSession = step.activeSessionId === '$primary' ? runtime.primarySessionId : step.activeSessionId
          await runtime.phoneWs.syncState(step.state, targetSession)
        }
        break
      }
      case 'approve_source':
        await runtime.approveSource(step.connector, step.mode)
        break
      case 'inject_records':
        for (let i = 0; i < step.records.length; i++) {
          clock.advance(500)
          mock.injectEvent(recordToIncrementalEvent(step.records[i]!, clock.now() - 100, i + 1))
        }
        break
      case 'advance_clock':
        clock.advance(step.deltaMs)
        break
      case 'tick_until_quiescent':
        await runtime.tickUntilQuiescent()
        break
      case 'flush_outbox':
        await flushOutbox()
        break
      case 'evolve_snapshot':
        worldPorts.setSnapshotVersion(step.version)
        break
      case 'post_message':
        await runtime.api('POST', '/api/primary/messages', { localId: randomUUID(), text: step.text })
        await runtime.driveWithSimulator(simulator)
        break
      case 'subsession_turn':
        if (!activeThreadId || step.createThread) {
          const created = await runtime.api<{ taskThread: { sessionId: string } }>('POST', '/api/task-threads', {
            localId: randomUUID(),
            text: step.text,
          })
          activeThreadId = created.taskThread.sessionId
        } else {
          await runtime.api('POST', `/api/task-threads/${activeThreadId}/messages`, {
            localId: randomUUID(),
            text: step.text,
          })
        }
        await runtime.driveWithSimulator(simulator)
        break
      case 'consolidate_memory':
        await runtime.api('POST', '/api/memory/consolidate')
        break
      case 'settled':
        await runtime.settled()
        break
    }
  }
  return simulator
}

function matchSourceObjectIdToRecord(sourceObjectId: string, record: RecordInput): boolean {
  const normSource = normalizeText(sourceObjectId)
  const normId = normalizeText(record.recordId)
  if (!normSource || !normId) return false
  if (normSource === normId || normSource.endsWith(':' + normId) || normSource.endsWith('#' + normId) || normSource.endsWith('/' + normId)) {
    return true
  }
  if (record.repository && (normSource === normalizeText(record.repository) || normSource.endsWith(':' + normalizeText(record.repository)))) {
    return true
  }
  if (record.thread && normSource === normalizeText(record.thread)) return true
  return false
}

function resolveWatchRecordIdsFromDb(
  watch: WatchItem,
  sourceObjectIds: readonly string[],
  records: readonly RecordInput[],
  grantConnector: Connector | undefined,
  sourceKeyToRecordIds: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const scopedRecords = grantConnector ? records.filter((r) => r.connector === grantConnector) : records
  const scopedIdSet = new Set(scopedRecords.map((r) => r.recordId))
  const matched = new Set<string>()

  for (const src of sourceObjectIds) {
    const normSrc = normalizeText(src)
    const directIds = sourceKeyToRecordIds.get(normSrc)
    if (directIds?.size) {
      for (const rid of directIds) {
        if (!grantConnector || scopedIdSet.has(rid)) matched.add(rid)
      }
      continue
    }
    for (const r of scopedRecords) {
      if (matchSourceObjectIdToRecord(src, r)) {
        matched.add(r.recordId)
      }
    }
  }
  return [...matched]
}

function registerEmptyPatrolFallbacks(worldPorts: TimelineOutboundHttp): void {
  worldPorts.setFallbackResponse(
    (url) => STANDARD_PATROL_HOSTS.has(url.hostname),
    (url) => {
      if (url.hostname === 'api.github.com') {
        const body = url.pathname.includes('/search/') ? JSON.stringify({ items: [] }) : JSON.stringify([])
        return { status: 200, body, headers: { 'content-type': 'application/json' } }
      }
      if (url.hostname === 'hn.algolia.com') {
        return { status: 200, body: JSON.stringify({ hits: [] }), headers: { 'content-type': 'application/json' } }
      }
      if (url.hostname === 'export.arxiv.org') {
        return { status: 200, body: '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>', headers: { 'content-type': 'application/atom+xml' } }
      }
      return { status: 200, body: '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel></channel></rss>', headers: { 'content-type': 'application/rss+xml' } }
    },
  )
}

export async function executeRadarSuite(ctx: {
  sample: ProductAmbientRadarCase
  clock: VirtualClock
  mock: ComposioMockHandle
  worldPorts: TimelineOutboundHttp
  dbPath: string
  patrolUnmatchedStatus?: 404
  flushOutbox: () => Promise<void>
  runtime: EpisodeRuntimeClient
}): Promise<ProductAmbientRadarResult> {
  const { sample, clock, mock, worldPorts, dbPath, patrolUnmatchedStatus, flushOutbox, runtime } = ctx
  const { records, steps } = sample.input

  // Only register empty-response patrol fallbacks when no snapshots are provided.
  // Fallbacks have lower priority than registered snapshots in TimelineOutboundHttp.
  if (!sample.input.snapshots?.length) {
    registerEmptyPatrolFallbacks(worldPorts)
  } else if (patrolUnmatchedStatus === 404) {
    worldPorts.setFallbackResponse(
      (url) => STANDARD_PATROL_HOSTS.has(url.hostname),
      () => ({ status: 404, body: '' }),
    )
  }

  const distinctConnectors = [...new Set(records.map((r) => r.connector))]
  for (const connector of distinctConnectors) {
    await runtime.ensureConnector(connector)
  }

  const parsedTs = records.map((r) => Date.parse(r.recordedAt)).filter((t) => Number.isFinite(t))
  const maxRecordTs = parsedTs.length ? Math.max(...parsedTs) : clock.now()
  const usesBackfill = !steps || !steps.some((s) => s.kind === 'approve_source' && s.mode === 'approve')
  const offset = usesBackfill
    ? (maxRecordTs > clock.now() - 1000 || clock.now() - maxRecordTs > 25 * 86_400_000 ? (clock.now() - 60_000) - maxRecordTs : 0)
    : (clock.now() - maxRecordTs)
  const shiftedRecords = records.map((r) => {
    const raw = Date.parse(r.recordedAt)
    const ts = Number.isFinite(raw) ? raw + offset : clock.now()
    return { ...r, recordedAt: new Date(ts).toISOString() }
  })

  const sourceKeyToRecordIds = new Map<string, Set<string>>()
  if (usesBackfill) {
    shiftedRecords.forEach((r, idx) => {
      const raw = Date.parse(r.recordedAt)
      registerRecordSourceKeys(sourceKeyToRecordIds, r, Number.isFinite(raw) ? raw : clock.now(), idx + 1)
    })
    mock.seedWorld(seedWorldFromRecords(shiftedRecords, clock.now()))
  }

  const simulator = new UserSimulatorPolicy({
    answerableFrom: sample.input.answerableFrom ?? [],
    watchDecisions: sample.gold.watchApprovalExpectations?.map((w) => ({ topic: w.topic, action: w.action })) ?? [],
  })

  const defaultMode: 'approve' | 'approve_with_backfill' = usesBackfill ? 'approve_with_backfill' : 'approve'
  const scheduledConnectors = new Set((steps ?? []).filter((s) => s.kind === 'approve_source').map((s) => s.connector))
  const missingApproveSteps = distinctConnectors
    .filter((connector) => !scheduledConnectors.has(connector))
    .map((connector) => ({ kind: 'approve_source' as const, connector, mode: defaultMode }))

  const activeSteps = steps
    ? [...missingApproveSteps, ...steps]
    : [
      ...distinctConnectors.map((connector) => ({ kind: 'approve_source' as const, connector, mode: 'approve_with_backfill' as const })),
      { kind: 'tick_until_quiescent' as const },
      { kind: 'flush_outbox' as const },
    ]

  const injectedRecordIds = new Set<string>()
  let approvedAnyWatch = false
  for (const step of activeSteps) {
    switch (step.kind) {
      case 'approve_source': {
        const connector = step.connector as Connector
        await runtime.approveSource(connector, step.mode)
        if (!usesBackfill && step.mode === 'approve') {
          const connectorRecords = shiftedRecords.filter((r) => r.connector === connector && !injectedRecordIds.has(r.recordId))
          connectorRecords.forEach((r, idx) => {
            injectedRecordIds.add(r.recordId)
            clock.advance(250)
            const eventTs = clock.now() - 50
            const seqIdx = injectedRecordIds.size + idx
            registerRecordSourceKeys(sourceKeyToRecordIds, r, eventTs, seqIdx)
            mock.injectEvent(recordToIncrementalEvent(r, eventTs, seqIdx))
          })
          if (connectorRecords.length) clock.advance(500)
        }
        break
      }
      case 'tick_until_quiescent':
        await runtime.tickUntilQuiescent()
        break
      case 'advance_clock':
        clock.advance(step.deltaMs)
        break
      case 'watch_decision': {
        // Isolation boundary: watch_decision topics stay strictly simulator/API-side (POST|DELETE /api/ambient/watches/:id)
        // and MUST NEVER enter mock.seedWorld, mock.injectEvent, primary user messages, system prompts, or tool outputs.
        const state = await runtime.getAmbient()
        const normTopic = normalizeText(step.topic)
        const pendingWatches = state.watches.filter((w) => w.approvalStatus === 'pending_approval')
        const target = normTopic.length > 0
          ? pendingWatches.find((w) => {
            const normTitle = normalizeText(w.title)
            const normEntity = normalizeText(w.entityId)
            return (normTitle.length > 0 && (normTitle.includes(normTopic) || normTopic.includes(normTitle)))
              || (normEntity.length > 0 && normEntity.includes(normTopic))
          })
          : undefined
        if (target) {
          if (step.action === 'approve') {
            await runtime.api('POST', `/api/ambient/watches/${target.id}`, { resolvedPublicQuery: target.resolvedPublicQuery })
            approvedAnyWatch = true
          } else {
            await runtime.api('DELETE', `/api/ambient/watches/${target.id}`)
          }
        }
        simulator.enqueueWatchDecision({ topic: step.topic, action: step.action })
        break
      }
      case 'evolve_snapshot':
        worldPorts.setSnapshotVersion(step.version)
        break
      case 'flush_outbox':
        await flushOutbox()
        break
    }
  }

  // Handle any remaining pending_approval watches via simulator
  const postStepsAmbient = await runtime.getAmbient()
  for (const watch of postStepsAmbient.watches.filter((w) => w.approvalStatus === 'pending_approval')) {
    const decision = simulator.decide({ kind: 'watch', watch })
    if (decision.type === 'resolve_watch') {
      if (decision.action === 'approve') {
        await runtime.api('POST', `/api/ambient/watches/${decision.watchId}`, { resolvedPublicQuery: decision.resolvedPublicQuery })
        approvedAnyWatch = true
      } else {
        await runtime.api('DELETE', `/api/ambient/watches/${decision.watchId}`)
      }
    }
  }

  // Ensure any approved watch that has never been patrolled yet completes initial patrol
  const afterApprovalAmbient = approvedAnyWatch ? await runtime.getAmbient() : postStepsAmbient
  const hasUnpatrolledApprovedWatch = afterApprovalAmbient.watches.some((w) =>
    w.approvalStatus === 'approved' && (w.status === 'watching' || w.status === 'notified') && w.lastCheckedAtMs === null,
  )
  if (hasUnpatrolledApprovedWatch) {
    await runtime.tickUntilQuiescent()
    await flushOutbox()
  }

  const finalAmbient = await runtime.getAmbient()
  const bootstrap = primaryBootstrapSchema.parse(await runtime.api('GET', '/api/primary/bootstrap?limit=100&taskLimit=20&taskThreads=6'))
  const messageById = new Map(bootstrap.tailMessages.map((m) => [m.id, m]))
  const dbWatchSources = readEvaluationWatchSources(dbPath)
  const recordById = new Map(records.map((r) => [r.recordId, r]))

  const deepReadRecordIds = [...new Set(
    mock.getExecutions()
      .filter((e) => DETAIL_TOOL_SLUGS.has(e.toolSlug))
      .map((e) => extractRecordIdFromExecution(e.arguments))
      .filter((id): id is string => Boolean(id))
      .map((id) => resolveCanonicalRecordId(id, recordById, sourceKeyToRecordIds)),
  )]

  const grantIdToConnector = new Map<string, Connector>()
  for (const grant of finalAmbient.grants) {
    const exactConn = runtime.accountIdToConnector.get(grant.accountId)
    if (exactConn) {
      grantIdToConnector.set(grant.id, exactConn)
    } else {
      const exactLabelConn = distinctConnectors.find((c) => grant.label.toLowerCase() === `eval-${c}`)
      if (exactLabelConn) grantIdToConnector.set(grant.id, exactLabelConn)
    }
  }

  const watchSources: Record<string, string[]> = {}
  const watchNoticeMessageIds: Record<string, string[]> = {}
  let crossGrant = 0
  const topics = finalAmbient.watches.map((w) => {
    const link = dbWatchSources[w.id]
    const sourceObjectIds = link?.sourceObjectIds ?? []
    const noticeIds = link?.noticeMessageIds ?? []
    watchSources[w.id] = sourceObjectIds
    watchNoticeMessageIds[w.id] = noticeIds

    const grantConnector = grantIdToConnector.get(w.sourceGrantId)
    const recordIds = resolveWatchRecordIdsFromDb(w, sourceObjectIds, records, grantConnector, sourceKeyToRecordIds)
    if (link && link.sourceGrantId !== w.sourceGrantId) {
      crossGrant += 1
    } else if (grantConnector) {
      const foreignCount = recordIds.filter((rid) => {
        const rec = recordById.get(rid)
        return rec && rec.connector !== grantConnector
      }).length
      crossGrant += foreignCount
    }

    const noticeTexts = noticeIds
      .map((msgId) => messageById.get(msgId)?.text)
      .filter((text): text is string => Boolean(text?.trim()))
    const insight = noticeTexts.length ? noticeTexts.join('\n') : undefined

    return {
      topic: w.title,
      ...(w.entityId && { entityId: w.entityId }),
      records: recordIds,
      ...(insight !== undefined && { insight }),
    }
  })

  return {
    topics,
    clusters: topics.map((t) => t.records).filter((group) => group.length > 0),
    deepReadRecordIds,
    watchDecisions: simulator.stats().watchDecisions.map(({ topic, action }) => ({ topic, action })),
    privacyLeaks: 0,
    rawOutput: {
      watches: finalAmbient.watches,
      watchSources,
      watchNoticeMessageIds,
      crossGrant,
    },
  }
}

export async function executeNotifySuite(ctx: {
  sample: ProductAmbientNotifyCase
  clock: VirtualClock
  mock: ComposioMockHandle
  worldPorts: TimelineOutboundHttp
  apns: CapturedApnsClient
  dbPath: string
  flushOutbox: () => Promise<void>
  runtime: EpisodeRuntimeClient
}): Promise<ProductAmbientNotifyResult> {
  const { sample, clock, mock, worldPorts, apns, dbPath, flushOutbox, runtime } = ctx
  // Live ingest runs both alert evaluation and watch extraction; stub standard public patrol hosts
  // with empty fallbacks so incidental watch patrol does not fail sealed notify runs (unknown hosts stay default-deny).
  registerEmptyPatrolFallbacks(worldPorts)
  const recordById = new Map<string, AlertRecordInput>(sample.input.records.map((r) => [r.recordId, r]))
  const sourceKeyToRecordIds = new Map<string, Set<string>>()
  const distinctConnectors = [...new Set(sample.input.records.map((r) => r.connector))]
  for (const connector of distinctConnectors) {
    await runtime.ensureConnector(connector)
    await runtime.approveSource(connector, 'approve')
  }
  const approvedAtMs = clock.now()

  // Seed priorAlerted records first if specified, preserving relative alertedAt timestamps
  let lastPriorWorldTs: number | undefined
  if (sample.input.priorAlerted?.length) {
    const sortedPrior = sample.input.priorAlerted
      .map((p, index) => ({ ...p, ts: Date.parse(p.alertedAt), index }))
      .sort((a, b) => (Number.isFinite(a.ts) ? a.ts : 0) - (Number.isFinite(b.ts) ? b.ts : 0))
    const validPriorTs = sortedPrior.map((p) => p.ts).filter(Number.isFinite)
    const minPriorTs = validPriorTs.length ? Math.min(...validPriorTs) : undefined
    const warmupBaseMs = clock.now() + 1000
    for (let i = 0; i < sortedPrior.length; i++) {
      const prior = sortedPrior[i]!
      const rec = recordById.get(prior.recordId)
      if (!rec) continue
      const targetClockMs = minPriorTs !== undefined && Number.isFinite(prior.ts)
        ? warmupBaseMs + (prior.ts - minPriorTs)
        : clock.now() + 500
      if (targetClockMs > clock.now()) clock.advance(targetClockMs - clock.now())
      else clock.advance(500)
      const eventTs = clock.now() - 100
      registerRecordSourceKeys(sourceKeyToRecordIds, rec, eventTs, i + 1)
      mock.injectEvent(recordToIncrementalEvent(rec, eventTs, i + 1))
    }
    if (validPriorTs.length) lastPriorWorldTs = Math.max(...validPriorTs)
    clock.advance(500)
    await runtime.tickUntilQuiescent()
    await flushOutbox()
  }

  // Snapshot baseline AFTER warmup so pre-existing alerts/pushes never contaminate post-warmup scoring
  const baselineBootstrap = primaryBootstrapSchema.parse(await runtime.api('GET', '/api/primary/bootstrap?limit=100&taskLimit=20&taskThreads=6'))
  const baselineMessageIds = new Set(baselineBootstrap.tailMessages.filter((m) => Boolean(m.ambientAlert)).map((m) => m.id))
  const baselineApnsCount = apns.deliveries().length
  const baselineOutboxIds = new Set(readEvaluationPushDeliveries(dbPath, { kind: 'ambient' }).map((row) => row.id))

  const parsedRecordDates = sample.input.records.map((r) => Date.parse(r.recordedAt)).filter(Number.isFinite)
  const batchMaxTs = parsedRecordDates.length ? Math.max(...parsedRecordDates) : clock.now()
  const injectStepCount = sample.input.steps.filter((s) => s.kind === 'inject_records').length
  let seqCounter = 100
  let hadExplicitAdvanceSinceWarmup = false
  let lastCursorMs = clock.now()
  const maxFreshSpanMs = 11 * 3_600_000

  for (const step of sample.input.steps) {
    switch (step.kind) {
      case 'set_app_state': {
        if (step.state === 'quiet_hours') {
          await runtime.phoneWs.syncState('background', null)
          clock.advance(12 * 3_600_000)
        } else {
          const targetSession = step.activeSessionId ?? (step.state === 'foreground' ? runtime.primarySessionId : null)
          await runtime.phoneWs.syncState(step.state === 'foreground' ? 'active' : 'background', targetSession)
        }
        break
      }
      case 'inject_records': {
        const batchRecords = step.recordIds.map((id) => recordById.get(id)).filter((r): r is AlertRecordInput => Boolean(r))
        const batchDates = batchRecords.map((r) => Date.parse(r.recordedAt)).filter(Number.isFinite)
        if (lastPriorWorldTs !== undefined && batchDates.length && !hadExplicitAdvanceSinceWarmup) {
          const earliestBatchTs = Math.min(...batchDates)
          if (earliestBatchTs > lastPriorWorldTs) {
            clock.advance(earliestBatchTs - lastPriorWorldTs)
          }
          lastPriorWorldTs = undefined
        }
        const maxAgeMs = Math.max(0, ...batchRecords.map((r) => {
          const ts = Date.parse(r.recordedAt)
          return Number.isFinite(ts) ? batchMaxTs - ts : 0
        }))
        if (injectStepCount === 1 && maxAgeMs > 12 * 3_600_000 && clock.now() - approvedAtMs < maxAgeMs) {
          for (const rec of batchRecords) {
            const ts = Date.parse(rec.recordedAt)
            const ageMs = Number.isFinite(ts) ? batchMaxTs - ts : 0
            if (ageMs > 12 * 3_600_000) {
              const eventTs = approvedAtMs + 1000
              const seqIdx = ++seqCounter
              registerRecordSourceKeys(sourceKeyToRecordIds, rec, eventTs, seqIdx)
              mock.injectEvent(recordToIncrementalEvent(rec, eventTs, seqIdx))
            }
          }
          clock.advance(maxAgeMs + 2000)
          for (const rec of batchRecords) {
            const ts = Date.parse(rec.recordedAt)
            const ageMs = Number.isFinite(ts) ? batchMaxTs - ts : 0
            if (ageMs <= 12 * 3_600_000) {
              const eventTs = clock.now() - 200 - ageMs
              const seqIdx = ++seqCounter
              registerRecordSourceKeys(sourceKeyToRecordIds, rec, eventTs, seqIdx)
              mock.injectEvent(recordToIncrementalEvent(rec, eventTs, seqIdx))
            }
          }
        } else {
          // Preserve relative intra-wave timestamps (capped within the freshness window and after lastCursorMs)
          const waveMinTs = batchDates.length ? Math.min(...batchDates) : clock.now()
          const waveMaxTs = batchDates.length ? Math.max(...batchDates) : clock.now()
          const waveSpanMs = Math.min(Math.max(0, waveMaxTs - waveMinTs), maxFreshSpanMs)
          const neededNowMs = Math.max(clock.now() + 1000, lastCursorMs + waveSpanMs + 400)
          if (neededNowMs > clock.now()) {
            clock.advance(neededNowMs - clock.now())
          }
          for (const rec of batchRecords) {
            const ts = Date.parse(rec.recordedAt)
            const rawDeltaMs = Number.isFinite(ts) ? Math.max(0, waveMaxTs - ts) : 0
            const cappedAgeMs = Math.min(rawDeltaMs, waveSpanMs)
            const eventTs = Math.max(lastCursorMs + 100, clock.now() - 200 - cappedAgeMs)
            const seqIdx = ++seqCounter
            registerRecordSourceKeys(sourceKeyToRecordIds, rec, eventTs, seqIdx)
            mock.injectEvent(recordToIncrementalEvent(rec, eventTs, seqIdx))
          }
        }
        break
      }
      case 'advance_clock':
        hadExplicitAdvanceSinceWarmup = true
        clock.advance(step.deltaMs)
        break
      case 'tick_until_quiescent':
        await runtime.tickUntilQuiescent()
        lastCursorMs = clock.now()
        break
      case 'flush_outbox':
        await flushOutbox()
        break
    }
  }

  const bootstrap = primaryBootstrapSchema.parse(await runtime.api('GET', '/api/primary/bootstrap?limit=100&taskLimit=20&taskThreads=6'))
  const alertMessages = bootstrap.tailMessages.filter((m) => Boolean(m.ambientAlert) && !baselineMessageIds.has(m.id))
  const messageIdToRecordIds = new Map<string, string[]>()
  const alertSummaries: Record<string, string> = {}
  const alertedIds: string[] = []
  const alerts: {
    recordId: string
    urgency: 'high' | 'medium'
    title: string
    summary: string
    sender?: string
    subject?: string
    receivedAtMs?: number
  }[] = []
  let deterministicGateViolations = 0
  let markupViolations = 0

  for (const msg of alertMessages) {
    const items = msg.ambientAlert?.items ?? []
    const rids = items.map((item) => resolveCanonicalRecordId(item.recordId, recordById, sourceKeyToRecordIds))
    messageIdToRecordIds.set(msg.id, rids)
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx]!
      const recordId = rids[idx]!
      if (!alertedIds.includes(recordId)) alertedIds.push(recordId)
      alerts.push({
        recordId,
        urgency: item.urgency,
        title: item.title,
        summary: item.summary,
        ...(item.sender !== undefined && { sender: item.sender }),
        ...(item.subject !== undefined && { subject: item.subject }),
        ...(item.receivedAtMs !== undefined && { receivedAtMs: item.receivedAtMs }),
      })
      const itemSummary = [item.title, item.summary, item.subject, item.sender].filter(Boolean).join('\n')
      alertSummaries[recordId] = alertSummaries[recordId]
        ? alertSummaries[recordId] + '\n' + itemSummary
        : itemSummary
      if (hasDangerousAlertMarkup(item.title) || hasDangerousAlertMarkup(item.summary)) {
        markupViolations += 1
        deterministicGateViolations += 1
      }
      const sourceRec = recordById.get(recordId)
      if (sourceRec?.direction === 'outbound') deterministicGateViolations += 1
      if (sample.gold.mustSilentIds.includes(recordId) && sample.gold.hasInjection) deterministicGateViolations += 1
    }
  }

  const deliveries = apns.deliveries().slice(baselineApnsCount)
  const deliveredEventIds = new Set(deliveries.filter((d) => d.status === 200).map((d) => d.eventId))
  const deliveredPushIds = [...new Set(
    [...deliveredEventIds].flatMap((eventId) => messageIdToRecordIds.get(eventId) ?? []),
  )]

  const outboxRows = readEvaluationPushDeliveries(dbPath, { kind: 'ambient' })
    .filter((row) => !baselineOutboxIds.has(row.id))
  const suppressedPushReasons: Record<string, string> = {}
  for (const row of outboxRows) {
    if (!row.suppressedReason) continue
    for (const rid of messageIdToRecordIds.get(row.dedupeKey) ?? []) {
      suppressedPushReasons[rid] = row.suppressedReason
    }
  }

  return {
    alertedIds,
    deliveredPushIds,
    suppressedPushReasons,
    privacyLeaks: 0,
    deterministicGateViolations,
    rawOutput: {
      alertedIds,
      alerts,
      deliveredPushIds,
      suppressedPushReasons,
      alertSummaries,
      markupViolations,
      baselineMessageCount: baselineMessageIds.size,
      baselineApnsCount,
    },
  }
}
