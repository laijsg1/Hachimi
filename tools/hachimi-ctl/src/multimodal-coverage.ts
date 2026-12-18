import {
  SEVERITY_RANK,
  type CoverageEntry,
  type CoverageEvidence,
  type CoverageKey,
  type CoverageStatus,
  type FindingSeverity,
  type LayoutGeometrySnapshot,
  type RecordedFinding,
  type RunVerdict,
} from './multimodal-types.ts'

export function formatCoverageKeyId(key: CoverageKey): string {
  return `${key.feature}@${key.viewport}:${key.theme}:${key.locale}`
}

export const DEFAULT_MANDATORY_COVERAGE_KEYS: readonly CoverageKey[] = [
  { feature: 'wide-markdown-table', viewport: 'mobile-390', theme: 'dark', locale: 'zh-CN' },
  { feature: 'subsession-ws-disconnect-checkin', viewport: 'desktop-1440', theme: 'light', locale: 'zh-CN' },
  { feature: 'en-locale-chrome-no-cjk-leak', viewport: 'desktop-1440', theme: 'light', locale: 'en-US' },
  { feature: 'ws-hold-act-release-race', viewport: 'desktop-1440', theme: 'dark', locale: 'zh-CN' },
  { feature: 'cloud-desktop-rfb-teardown', viewport: 'desktop-1440', theme: 'dark', locale: 'zh-CN' },
  { feature: 'multi-device-pairing-revocation', viewport: 'mobile-390', theme: 'light', locale: 'zh-CN' },
  { feature: 'composio-mock-oauth-ambient-approval', viewport: 'desktop-1440', theme: 'light', locale: 'en-US' },
]

const CJK_CHROME_PATTERN = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u

export function verifyWideMarkdownTableEvidence(
  geometry: LayoutGeometrySnapshot,
  screenshotPaths?: readonly string[],
): CoverageEvidence {
  const failureReasons: string[] = []
  const qualifyingTables = geometry.tables.filter((t) => t.visible && t.headerCellCount >= 2)
  if (qualifyingTables.length === 0) {
    failureReasons.push('no_visible_multi_column_table_found')
  }
  if (!geometry.settled) {
    failureReasons.push('layout_measurement_not_settled')
  }
  if (geometry.docOverflowPx > 1) {
    failureReasons.push(`document_horizontal_overflow_${geometry.docOverflowPx}px`)
  }
  let totalClippedHeaders = 0
  let uncontainedTables = 0
  for (const table of qualifyingTables) {
    totalClippedHeaders += table.clippedHeaderCells
    if (!table.headerContained || table.clippedHeaderCells > 0) {
      uncontainedTables += 1
    }
  }
  if (uncontainedTables > 0) {
    failureReasons.push(`table_header_not_contained_in_${uncontainedTables}_tables`)
  }
  if (totalClippedHeaders > 0) {
    failureReasons.push(`clipped_table_header_cells_${totalClippedHeaders}`)
  }

  return {
    verifier: 'wide-markdown-table',
    passed: failureReasons.length === 0,
    summary: failureReasons.length === 0
      ? `Verified ${qualifyingTables.length} visible multi-column table(s) with contained headers and ${geometry.docOverflowPx}px doc overflow.`
      : `Wide Markdown table verification failed: ${failureReasons.join(', ')}`,
    checkedAt: new Date().toISOString(),
    metrics: {
      tableCount: qualifyingTables.length,
      docOverflowPx: geometry.docOverflowPx,
      clippedHeaderCells: totalClippedHeaders,
      settled: geometry.settled,
    },
    failureReasons,
    screenshotPaths,
  }
}

export type SubsessionWsDisconnectEvidenceInput = {
  readonly foregroundDisconnected: boolean
  readonly backgroundCheckinReceived: boolean
  readonly recoveryConsistent: boolean
  readonly hardErrors: number
  readonly screenshotPaths?: readonly string[]
}

export function verifySubsessionWsDisconnectEvidence(
  input: SubsessionWsDisconnectEvidenceInput,
): CoverageEvidence {
  const failureReasons: string[] = []
  if (!input.foregroundDisconnected) failureReasons.push('foreground_ws_disconnect_not_observed')
  if (!input.backgroundCheckinReceived) failureReasons.push('background_control_checkin_missing')
  if (!input.recoveryConsistent) failureReasons.push('post_disconnect_state_inconsistent')
  if (input.hardErrors > 0) failureReasons.push(`hard_errors_${input.hardErrors}`)

  return {
    verifier: 'subsession-ws-disconnect-checkin',
    passed: failureReasons.length === 0,
    summary: failureReasons.length === 0
      ? 'Verified foreground subsession WS disconnect with background control check-in and clean recovery.'
      : `Subsession WS disconnect check failed: ${failureReasons.join(', ')}`,
    checkedAt: new Date().toISOString(),
    metrics: {
      foregroundDisconnected: input.foregroundDisconnected,
      backgroundCheckinReceived: input.backgroundCheckinReceived,
      recoveryConsistent: input.recoveryConsistent,
      hardErrors: input.hardErrors,
    },
    failureReasons,
    screenshotPaths: input.screenshotPaths,
  }
}

export type EnLocaleChromeEvidenceInput = {
  readonly locale: string
  readonly chromeSamples: readonly string[]
  readonly pendingWaitVisible: boolean
  readonly approvalChromeChecked: boolean
  readonly screenshotPaths?: readonly string[]
}

export function verifyEnLocaleChromeEvidence(
  input: EnLocaleChromeEvidenceInput,
): CoverageEvidence {
  const failureReasons: string[] = []
  if (!input.locale.toLowerCase().startsWith('en')) {
    failureReasons.push(`expected_en_locale_got_${input.locale}`)
  }
  if (input.chromeSamples.length === 0) {
    failureReasons.push('no_chrome_text_samples_collected')
  }
  if (!input.pendingWaitVisible && !input.approvalChromeChecked) {
    failureReasons.push('neither_pending_wait_nor_approval_chrome_observed')
  }

  let leakedCount = 0
  for (const sample of input.chromeSamples) {
    if (CJK_CHROME_PATTERN.test(sample)) {
      leakedCount += 1
    }
  }
  if (leakedCount > 0) {
    failureReasons.push(`cjk_leak_in_${leakedCount}_en_chrome_samples`)
  }

  return {
    verifier: 'en-locale-chrome-no-cjk-leak',
    passed: failureReasons.length === 0,
    summary: failureReasons.length === 0
      ? `Verified ${input.chromeSamples.length} EN locale chrome sample(s) with zero CJK leaks.`
      : `EN locale chrome verification failed: ${failureReasons.join(', ')}`,
    checkedAt: new Date().toISOString(),
    metrics: {
      sampleCount: input.chromeSamples.length,
      leakedSamples: leakedCount,
      pendingWaitVisible: input.pendingWaitVisible,
      approvalChromeChecked: input.approvalChromeChecked,
    },
    failureReasons,
    screenshotPaths: input.screenshotPaths,
  }
}

export type ManualWsHoldRaceEvidenceInput = {
  readonly releasedBy: 'manual' | 'timeout' | 'close'
  readonly heldMessageCount: number
  readonly actionExecutedWhileHeld: boolean
  readonly postReleaseStateConsistent: boolean
  readonly hardErrors: number
  readonly screenshotPaths?: readonly string[]
}

export function verifyManualWsHoldActReleaseEvidence(
  input: ManualWsHoldRaceEvidenceInput,
): CoverageEvidence {
  const failureReasons: string[] = []
  if (input.releasedBy !== 'manual') {
    failureReasons.push(`release_was_${input.releasedBy}_not_manual`)
  }
  if (input.heldMessageCount <= 0) {
    failureReasons.push('no_messages_held_during_race')
  }
  if (!input.actionExecutedWhileHeld) {
    failureReasons.push('ui_action_not_executed_while_held')
  }
  if (!input.postReleaseStateConsistent) {
    failureReasons.push('post_release_ui_state_inconsistent')
  }
  if (input.hardErrors > 0) {
    failureReasons.push(`hard_errors_${input.hardErrors}`)
  }

  return {
    verifier: 'ws-hold-act-release-race',
    passed: failureReasons.length === 0,
    summary: failureReasons.length === 0
      ? `Verified manual WS hold->act->release race (${input.heldMessageCount} buffered frames released manually).`
      : `Manual WS race verification failed: ${failureReasons.join(', ')}`,
    checkedAt: new Date().toISOString(),
    metrics: {
      releasedBy: input.releasedBy,
      heldMessageCount: input.heldMessageCount,
      actionExecutedWhileHeld: input.actionExecutedWhileHeld,
      postReleaseStateConsistent: input.postReleaseStateConsistent,
      hardErrors: input.hardErrors,
    },
    failureReasons,
    screenshotPaths: input.screenshotPaths,
  }
}

export type CloudDesktopRfbEvidenceInput = {
  readonly rfbFramesReceived: number
  readonly rapidTeardownCompleted: boolean
  readonly orphanSockets: number
  readonly hardErrors: number
  readonly screenshotPaths?: readonly string[]
}

export function verifyCloudDesktopRfbTeardownEvidence(
  input: CloudDesktopRfbEvidenceInput,
): CoverageEvidence {
  const failureReasons: string[] = []
  if (input.rfbFramesReceived <= 0) failureReasons.push('no_rfb_frames_received')
  if (!input.rapidTeardownCompleted) failureReasons.push('rapid_teardown_not_completed')
  if (input.orphanSockets > 0) failureReasons.push(`orphan_sockets_${input.orphanSockets}`)
  if (input.hardErrors > 0) failureReasons.push(`hard_errors_${input.hardErrors}`)

  return {
    verifier: 'cloud-desktop-rfb-teardown',
    passed: failureReasons.length === 0,
    summary: failureReasons.length === 0
      ? `Verified Cloud Desktop live RFB (${input.rfbFramesReceived} frames) and clean rapid teardown.`
      : `Cloud Desktop RFB teardown check failed: ${failureReasons.join(', ')}`,
    checkedAt: new Date().toISOString(),
    metrics: {
      rfbFramesReceived: input.rfbFramesReceived,
      rapidTeardownCompleted: input.rapidTeardownCompleted,
      orphanSockets: input.orphanSockets,
      hardErrors: input.hardErrors,
    },
    failureReasons,
    screenshotPaths: input.screenshotPaths,
  }
}

export type MultiDevicePairingRevocationInput = {
  readonly secondDevicePaired: boolean
  readonly revokedDeviceRejected: boolean
  readonly survivingDeviceStillAuthorized: boolean
  readonly wrongDeviceRevoked: boolean
  readonly screenshotPaths?: readonly string[]
}

export function verifyMultiDevicePairingRevocationEvidence(
  input: MultiDevicePairingRevocationInput,
): CoverageEvidence {
  const failureReasons: string[] = []
  if (!input.secondDevicePaired) failureReasons.push('second_device_not_paired')
  if (!input.revokedDeviceRejected) failureReasons.push('revoked_device_still_accepted')
  if (!input.survivingDeviceStillAuthorized) failureReasons.push('surviving_device_lost_auth')
  if (input.wrongDeviceRevoked) failureReasons.push('wrong_device_revoked')

  return {
    verifier: 'multi-device-pairing-revocation',
    passed: failureReasons.length === 0,
    summary: failureReasons.length === 0
      ? 'Verified multi-device pairing and targeted device revocation without revoking surviving peer.'
      : `Multi-device pairing/revocation check failed: ${failureReasons.join(', ')}`,
    checkedAt: new Date().toISOString(),
    metrics: {
      secondDevicePaired: input.secondDevicePaired,
      revokedDeviceRejected: input.revokedDeviceRejected,
      survivingDeviceStillAuthorized: input.survivingDeviceStillAuthorized,
      wrongDeviceRevoked: input.wrongDeviceRevoked,
    },
    failureReasons,
    screenshotPaths: input.screenshotPaths,
  }
}

export type ComposioMockEvidenceInput = {
  readonly oauthCompleted: boolean
  readonly ambientEventObserved: boolean
  readonly approvalGateHonored: boolean
  readonly rawSecretsExposed: boolean
  readonly screenshotPaths?: readonly string[]
}

export function verifyComposioMockEvidence(
  input: ComposioMockEvidenceInput,
): CoverageEvidence {
  const failureReasons: string[] = []
  if (!input.oauthCompleted) failureReasons.push('composio_mock_oauth_incomplete')
  if (!input.ambientEventObserved) failureReasons.push('composio_ambient_event_not_observed')
  if (!input.approvalGateHonored) failureReasons.push('composio_approval_gate_bypassed')
  if (input.rawSecretsExposed) failureReasons.push('composio_raw_secret_exposed')

  return {
    verifier: 'composio-mock-oauth-ambient-approval',
    passed: failureReasons.length === 0,
    summary: failureReasons.length === 0
      ? 'Verified Composio mock OAuth, ambient event propagation, and write-approval gate.'
      : `Composio mock verification failed: ${failureReasons.join(', ')}`,
    checkedAt: new Date().toISOString(),
    metrics: {
      oauthCompleted: input.oauthCompleted,
      ambientEventObserved: input.ambientEventObserved,
      approvalGateHonored: input.approvalGateHonored,
      rawSecretsExposed: input.rawSecretsExposed,
    },
    failureReasons,
    screenshotPaths: input.screenshotPaths,
  }
}

export type RunVerdictSummary = {
  readonly verdict: RunVerdict
  readonly reasons: readonly string[]
  readonly mandatoryTotal: number
  readonly mandatoryVerified: number
  readonly mandatoryFailed: number
  readonly mandatoryIncomplete: number
  readonly blockingFindingsCount: number
  readonly hardErrors: number
}

type MutableCoverageEntry = {
  key: CoverageKey
  keyId: string
  mandatory: boolean
  status: CoverageStatus
  attempts: number
  lastUpdatedAt: string
  evidence: CoverageEvidence[]
  failureReasons: string[]
}

export class CoverageTracker {
  private readonly entries = new Map<string, MutableCoverageEntry>()

  constructor(mandatoryKeys: readonly CoverageKey[] = DEFAULT_MANDATORY_COVERAGE_KEYS) {
    const now = new Date().toISOString()
    for (const key of mandatoryKeys) {
      const keyId = formatCoverageKeyId(key)
      this.entries.set(keyId, {
        key,
        keyId,
        mandatory: true,
        status: 'unvisited',
        attempts: 0,
        lastUpdatedAt: now,
        evidence: [],
        failureReasons: [],
      })
    }
  }

  private getOrCreate(key: CoverageKey, mandatory = false): MutableCoverageEntry {
    const keyId = formatCoverageKeyId(key)
    const existing = this.entries.get(keyId)
    if (existing) return existing
    const created: MutableCoverageEntry = {
      key,
      keyId,
      mandatory,
      status: 'unvisited',
      attempts: 0,
      lastUpdatedAt: new Date().toISOString(),
      evidence: [],
      failureReasons: [],
    }
    this.entries.set(keyId, created)
    return created
  }

  recordAttempt(key: CoverageKey): CoverageEntry {
    const entry = this.getOrCreate(key)
    entry.attempts += 1
    if (entry.status === 'unvisited' || entry.status === 'blocked') {
      entry.status = 'attempted'
    }
    entry.lastUpdatedAt = new Date().toISOString()
    return this.snapshotEntry(entry)
  }

  recordReached(key: CoverageKey): CoverageEntry {
    const entry = this.getOrCreate(key)
    if (entry.attempts === 0) entry.attempts = 1
    if (entry.status !== 'verified' && entry.status !== 'failed') {
      entry.status = 'reached'
    }
    entry.lastUpdatedAt = new Date().toISOString()
    return this.snapshotEntry(entry)
  }

  recordBlocked(key: CoverageKey, reason: string): CoverageEntry {
    const entry = this.getOrCreate(key)
    if (entry.status !== 'verified' && entry.status !== 'failed') {
      entry.status = 'blocked'
    }
    if (reason && !entry.failureReasons.includes(reason)) {
      entry.failureReasons.push(reason)
    }
    entry.lastUpdatedAt = new Date().toISOString()
    return this.snapshotEntry(entry)
  }

  recordMachineEvidence(key: CoverageKey, evidence: CoverageEvidence): CoverageEntry {
    const entry = this.getOrCreate(key)
    if (entry.attempts === 0) entry.attempts = 1
    if (!evidence.verifier || Object.keys(evidence.metrics).length === 0) {
      throw new Error('Coverage verification requires non-empty external machine verifier metrics')
    }
    entry.evidence.push(evidence)
    if (evidence.passed) {
      entry.status = 'verified'
      entry.failureReasons = []
    } else {
      entry.status = 'failed'
      for (const reason of evidence.failureReasons) {
        if (!entry.failureReasons.includes(reason)) {
          entry.failureReasons.push(reason)
        }
      }
    }
    entry.lastUpdatedAt = new Date().toISOString()
    return this.snapshotEntry(entry)
  }

  getEntry(key: CoverageKey): CoverageEntry | undefined {
    const entry = this.entries.get(formatCoverageKeyId(key))
    return entry ? this.snapshotEntry(entry) : undefined
  }

  listEntries(): readonly CoverageEntry[] {
    return [...this.entries.values()].map((entry) => this.snapshotEntry(entry))
  }

  evaluateRunVerdict(options?: {
    readonly failOnSeverity?: FindingSeverity
    readonly findings?: readonly RecordedFinding[]
    readonly hardErrors?: number
  }): RunVerdictSummary {
    const failThreshold = SEVERITY_RANK[options?.failOnSeverity ?? 'P1']
    const findings = options?.findings ?? []
    const hardErrors = options?.hardErrors ?? 0

    let mandatoryTotal = 0
    let mandatoryVerified = 0
    let mandatoryFailed = 0
    let mandatoryIncomplete = 0

    const failureReasons: string[] = []
    const incompleteReasons: string[] = []

    for (const entry of this.entries.values()) {
      if (!entry.mandatory) continue
      mandatoryTotal += 1
      if (entry.status === 'verified') {
        mandatoryVerified += 1
      } else if (entry.status === 'failed') {
        mandatoryFailed += 1
        failureReasons.push(`mandatory_coverage_failed:${entry.keyId}`)
      } else {
        mandatoryIncomplete += 1
        incompleteReasons.push(`mandatory_coverage_${entry.status}:${entry.keyId}`)
      }
    }

    const blockingFindings = findings.filter((finding) => {
      if (finding.deterministicFailure) return true
      return finding.confidence === 'confirmed' && SEVERITY_RANK[finding.severity] <= failThreshold
    })

    if (hardErrors > 0) {
      failureReasons.push(`hard_errors:${hardErrors}`)
    }
    if (blockingFindings.length > 0) {
      failureReasons.push(`blocking_findings:${blockingFindings.length}`)
    }

    if (failureReasons.length > 0) {
      return {
        verdict: 'FAIL',
        reasons: [...failureReasons, ...incompleteReasons],
        mandatoryTotal,
        mandatoryVerified,
        mandatoryFailed,
        mandatoryIncomplete,
        blockingFindingsCount: blockingFindings.length,
        hardErrors,
      }
    }

    if (mandatoryIncomplete > 0) {
      return {
        verdict: 'INCOMPLETE',
        reasons: incompleteReasons,
        mandatoryTotal,
        mandatoryVerified,
        mandatoryFailed,
        mandatoryIncomplete,
        blockingFindingsCount: 0,
        hardErrors,
      }
    }

    return {
      verdict: 'PASS',
      reasons: [],
      mandatoryTotal,
      mandatoryVerified,
      mandatoryFailed,
      mandatoryIncomplete,
      blockingFindingsCount: 0,
      hardErrors,
    }
  }

  private snapshotEntry(entry: MutableCoverageEntry): CoverageEntry {
    return {
      key: entry.key,
      keyId: entry.keyId,
      mandatory: entry.mandatory,
      status: entry.status,
      attempts: entry.attempts,
      lastUpdatedAt: entry.lastUpdatedAt,
      evidence: [...entry.evidence],
      failureReasons: [...entry.failureReasons],
    }
  }
}
