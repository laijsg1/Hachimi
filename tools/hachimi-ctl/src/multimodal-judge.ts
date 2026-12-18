import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { RunVerdictSummary } from './multimodal-coverage.ts'
import { encodePngDataUrl } from './multimodal-llm.ts'
import { redactForLlmAndArtifacts, redactUnknown } from './multimodal-sanitization.ts'
import {
  SEVERITY_RANK,
  type CoverageEntry,
  type FindingSeverity,
  type JudgeDecisionStatus,
  type JudgeVerdict,
  type MultimodalContentPart,
  type MultimodalLlmClient,
  type MultimodalMessage,
  type RecordedFinding,
} from './multimodal-types.ts'

export const JUDGE_SYSTEM_PROMPT = [
  'You are an independent Pass 2 Multimodal Visual Judge auditing UI/UX findings from a completed exploratory run.',
  'You receive bounded batches (at most 4 full-resolution PNG screenshots per call) paired with redacted action traces, DOM layout geometry, and WebSocket timelines.',
  'For each findingId in the batch, classify status strictly as one of: "confirmed", "suspected", "inconclusive", or "deduplicated".',
  'CRITICAL AUTHORITY RULE: You may verify, refine, or deduplicate visual findings, but you may NEVER dismiss or downgrade a deterministic invariant failure (hard runtime errors, layout geometry overflow, clipped table headers, EN locale CJK leaks, wrong-device revocation).',
  'Return strictly valid JSON with schema: {"verdicts":[{"findingId":"...","status":"confirmed|suspected|inconclusive|deduplicated","severity":"P0|P1|P2|P3","rationale":"...","duplicateOf":"optional-id"}],"new_findings":[{"title":"...","severity":"P0|P1|P2|P3","confidence":"confirmed|suspected|inconclusive","summary":"...","rationale":"...","screenshotIndex":0}]}.',
].join('\n')

const judgeNewFindingSchema = z.object({
  title: z.string().min(1),
  severity: z.enum(['P0', 'P1', 'P2', 'P3']),
  confidence: z.enum(['confirmed', 'suspected', 'inconclusive']).default('confirmed'),
  summary: z.string().min(1),
  rationale: z.string().min(1),
  screenshotIndex: z.number().int().nonnegative().optional(),
})

const judgeResponseSchema = z.object({
  verdicts: z.array(
    z.object({
      findingId: z.string().min(1),
      status: z.enum(['confirmed', 'suspected', 'inconclusive', 'deduplicated']),
      severity: z.enum(['P0', 'P1', 'P2', 'P3']),
      rationale: z.string().min(1),
      duplicateOf: z.string().min(1).optional(),
    }),
  ).default([]),
  new_findings: z.array(judgeNewFindingSchema).optional(),
})

export type CuratedScreenshotItem = {
  readonly label: string
  readonly path: string
  readonly feature?: string
}

export type RunVisualJudgeInput = {
  readonly client: MultimodalLlmClient
  readonly teardownCompleted: boolean
  readonly findings: readonly RecordedFinding[]
  readonly curatedScreenshots?: readonly CuratedScreenshotItem[]
  readonly maxScreenshotsPerCall?: number
  readonly extraSecrets?: readonly string[]
}

export type JudgeBatchGroup = {
  readonly batchIndex: number
  readonly findings: readonly RecordedFinding[]
  readonly screenshotPaths: readonly string[]
}

export type VisualJudgeResult = {
  readonly verdicts: readonly JudgeVerdict[]
  readonly finalizedFindings: readonly RecordedFinding[]
  readonly batchCount: number
  readonly totalScreenshotsReviewed: number
}

export function groupFindingsIntoBoundedBatches(
  findings: readonly RecordedFinding[],
  maxScreenshotsPerCall = 4,
): readonly JudgeBatchGroup[] {
  const limit = Math.max(1, Math.min(4, maxScreenshotsPerCall))
  const groups: JudgeBatchGroup[] = []
  let currentFindings: RecordedFinding[] = []
  let currentScreenshots: string[] = []
  let seenInBatch = new Set<string>()

  for (const finding of findings) {
    const uniquePaths = [...new Set(finding.screenshotPaths)].slice(0, limit)
    const newPaths = uniquePaths.filter((p) => !seenInBatch.has(p))

    if (
      currentFindings.length > 0
      && (currentScreenshots.length + newPaths.length > limit || currentFindings.length >= limit)
    ) {
      groups.push({
        batchIndex: groups.length,
        findings: currentFindings,
        screenshotPaths: currentScreenshots,
      })
      currentFindings = []
      currentScreenshots = []
      seenInBatch = new Set<string>()
    }

    currentFindings.push(finding)
    for (const p of uniquePaths) {
      if (!seenInBatch.has(p) && currentScreenshots.length < limit) {
        seenInBatch.add(p)
        currentScreenshots.push(p)
      }
    }
  }

  if (currentFindings.length > 0) {
    groups.push({
      batchIndex: groups.length,
      findings: currentFindings,
      screenshotPaths: currentScreenshots,
    })
  }

  return groups
}

function moreSevere(a: FindingSeverity, b: FindingSeverity): FindingSeverity {
  return SEVERITY_RANK[a] <= SEVERITY_RANK[b] ? a : b
}

export function applyJudgeAuthorityGuard(
  finding: RecordedFinding,
  proposed: {
    readonly status: JudgeDecisionStatus
    readonly severity: FindingSeverity
    readonly rationale: string
    readonly duplicateOf?: string
  },
): JudgeVerdict {
  const isDeterministic = finding.deterministicFailure || finding.origin === 'deterministic_invariant'
  if (!isDeterministic) {
    return {
      findingId: finding.id,
      status: proposed.status,
      severity: proposed.severity,
      rationale: proposed.rationale,
      duplicateOf: proposed.duplicateOf,
      protectedByDeterministicInvariant: false,
    }
  }

  const enforcedSeverity = moreSevere(finding.severity, proposed.severity)
  const attemptedDowngrade = proposed.status !== 'confirmed' || SEVERITY_RANK[proposed.severity] > SEVERITY_RANK[finding.severity]
  const rationale = attemptedDowngrade
    ? `${proposed.rationale} [Authority guard: deterministic invariant failure cannot be downgraded or silenced by visual judge; preserved as confirmed ${enforcedSeverity}.]`
    : proposed.rationale

  return {
    findingId: finding.id,
    status: 'confirmed',
    severity: enforcedSeverity,
    rationale,
    protectedByDeterministicInvariant: true,
  }
}

function parseJudgeJsonOutput(text: string): z.infer<typeof judgeResponseSchema> | null {
  const candidates: string[] = []
  const trimmed = text.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed)
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/giu
  for (const match of text.matchAll(fenced)) {
    const body = match[1]?.trim()
    if (body) candidates.push(body)
  }
  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first >= 0 && last > first) {
    candidates.push(text.slice(first, last + 1))
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      const checked = judgeResponseSchema.safeParse(parsed)
      if (checked.success) return checked.data
    } catch {
      // Try next candidate
    }
  }
  return null
}

async function loadPngParts(paths: readonly string[]): Promise<{
  readonly parts: readonly MultimodalContentPart[]
  readonly loadedCount: number
}> {
  const parts: MultimodalContentPart[] = []
  let loadedCount = 0
  for (const filePath of paths) {
    try {
      const bytes = await readFile(filePath)
      const dataUrl = encodePngDataUrl(bytes)
      parts.push({
        type: 'image_url',
        image_url: { url: dataUrl, detail: 'high' },
      })
      loadedCount += 1
    } catch {
      parts.push({
        type: 'text',
        text: `[Screenshot unavailable or non-PNG: ${filePath}]`,
      })
    }
  }
  return { parts, loadedCount }
}

export async function runIndependentVisualJudge(
  input: RunVisualJudgeInput,
): Promise<VisualJudgeResult> {
  if (!input.teardownCompleted) {
    throw new Error('Pass 2 Independent Visual Judge must only run AFTER target server teardown completes')
  }

  const maxPerCall = Math.max(1, Math.min(4, input.maxScreenshotsPerCall ?? 4))
  const batches = groupFindingsIntoBoundedBatches(input.findings, maxPerCall)
  const verdictsById = new Map<string, JudgeVerdict>()
  let totalScreenshotsReviewed = 0

  for (const batch of batches) {
    const sanitizedPayload = redactUnknown(
      batch.findings.map((finding) => ({
        id: finding.id,
        title: finding.title,
        severity: finding.severity,
        confidence: finding.confidence,
        origin: finding.origin,
        deterministicFailure: finding.deterministicFailure,
        feature: finding.feature,
        viewport: finding.viewport,
        theme: finding.theme,
        locale: finding.locale,
        summary: finding.summary,
        evidenceSummary: finding.evidenceSummary,
        geometrySnapshot: finding.geometrySnapshot,
        actionTraceSlice: finding.actionTraceSlice,
        wsTimelineSlice: finding.wsTimelineSlice,
      })),
      input.extraSecrets,
    )

    const { parts: imageParts, loadedCount } = await loadPngParts(batch.screenshotPaths)
    totalScreenshotsReviewed += loadedCount

    const userContent: MultimodalContentPart[] = [
      {
        type: 'text',
        text: `Evaluate Pass 2 findings batch #${batch.batchIndex + 1} (${batch.findings.length} finding(s), ${loadedCount} screenshot(s)):\n${JSON.stringify(sanitizedPayload, null, 2)}`,
      },
      ...imageParts,
    ]

    const messages: MultimodalMessage[] = [
      { role: 'system', content: JUDGE_SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ]

    const response = await input.client.completeTurn({
      messages,
      expectJsonObject: true,
      temperature: 0.1,
    })

    const parsed = parseJudgeJsonOutput(response.assistantText)
    const parsedMap = new Map(
      (parsed?.verdicts ?? []).map((item) => [item.findingId, item]),
    )

    for (const finding of batch.findings) {
      const proposed = parsedMap.get(finding.id)
      const guarded = applyJudgeAuthorityGuard(
        finding,
        proposed ?? {
          status: finding.deterministicFailure ? 'confirmed' : 'inconclusive',
          severity: finding.severity,
          rationale: 'Judge did not return an explicit verdict for this finding; defaulted safely.',
        },
      )
      verdictsById.set(finding.id, {
        ...guarded,
        rationale: redactForLlmAndArtifacts(guarded.rationale, input.extraSecrets),
      })
    }
  }

  // Review curated coverage matrix screenshots and parse any judge-only findings (P2-12)
  const extraCurated = (input.curatedScreenshots ?? []).filter(Boolean)
  const judgeDiscoveredFindings: RecordedFinding[] = []
  const knownTitleKeys = new Set(
    input.findings.map((f) => f.title.trim().toLowerCase()),
  )
  let extraBatchCount = 0
  for (let i = 0; i < extraCurated.length; i += maxPerCall) {
    const slice = extraCurated.slice(i, i + maxPerCall)
    const { parts: imageParts, loadedCount } = await loadPngParts(slice.map((item) => item.path))
    if (loadedCount === 0) continue
    totalScreenshotsReviewed += loadedCount
    extraBatchCount += 1

    const messages: MultimodalMessage[] = [
      { role: 'system', content: JUDGE_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Curated coverage matrix visual audit batch (${slice.map((item, idx) => `[${idx}] ${item.label}`).join(', ')}). Report any newly discovered visual defects in "new_findings", or return {"verdicts":[],"new_findings":[]} if clean.`,
          },
          ...imageParts,
        ],
      },
    ]

    const curatedResp = await input.client.completeTurn({
      messages,
      expectJsonObject: true,
      temperature: 0.1,
    })
    const curatedParsed = parseJudgeJsonOutput(curatedResp.assistantText)
    for (const item of curatedParsed?.new_findings ?? []) {
      const safeTitle = redactForLlmAndArtifacts(item.title, input.extraSecrets)
      const normTitle = safeTitle.trim().toLowerCase()
      if (knownTitleKeys.has(normTitle)) continue
      knownTitleKeys.add(normTitle)

      const matchedShot = item.screenshotIndex !== undefined
        ? slice[item.screenshotIndex]
        : slice[0]
      const findingId = `judge-curated-${judgeDiscoveredFindings.length + 1}`
      const safeSummary = redactForLlmAndArtifacts(item.summary, input.extraSecrets)
      const safeRationale = redactForLlmAndArtifacts(item.rationale, input.extraSecrets)

      judgeDiscoveredFindings.push({
        id: findingId,
        title: safeTitle,
        severity: item.severity,
        confidence: item.confidence,
        origin: 'judge_visual',
        deterministicFailure: false,
        summary: safeSummary,
        evidenceSummary: `Curated visual audit: ${matchedShot?.label ?? 'curated batch'}`,
        screenshotPaths: matchedShot ? [matchedShot.path] : slice.map((s) => s.path),
        actionTraceSlice: [],
      })
      verdictsById.set(findingId, {
        findingId,
        status: item.confidence,
        severity: item.severity,
        rationale: safeRationale,
        protectedByDeterministicInvariant: false,
      })
    }
  }

  const verdicts: JudgeVerdict[] = []
  const finalizedFindings: RecordedFinding[] = []

  for (const finding of [...input.findings, ...judgeDiscoveredFindings]) {
    const verdict = verdictsById.get(finding.id) ?? applyJudgeAuthorityGuard(finding, {
      status: finding.deterministicFailure ? 'confirmed' : 'inconclusive',
      severity: finding.severity,
      rationale: 'No judge verdict produced.',
    })
    verdicts.push(verdict)

    const finalizedConfidence = verdict.status === 'confirmed'
      ? 'confirmed'
      : verdict.status === 'suspected'
        ? 'suspected'
        : 'inconclusive'

    finalizedFindings.push({
      ...finding,
      severity: verdict.severity,
      confidence: finding.deterministicFailure ? 'confirmed' : finalizedConfidence,
    })
  }

  return {
    verdicts,
    finalizedFindings,
    batchCount: batches.length + extraBatchCount,
    totalScreenshotsReviewed,
  }
}

export type SanitizedArtifactsInput = {
  readonly outputDir: string
  readonly runMeta: {
    readonly runId: string
    readonly model: string
    readonly targetEnv: string
    readonly startedAt: string
    readonly finishedAt: string
    readonly stepsExecuted: number
    readonly hardErrors: number
  }
  readonly verdictSummary: RunVerdictSummary
  readonly coverage: readonly CoverageEntry[]
  readonly findings: readonly RecordedFinding[]
  readonly verdicts: readonly JudgeVerdict[]
  readonly extraSecrets?: readonly string[]
}

export type SanitizedArtifactsOutput = {
  readonly reportPath: string
  readonly findingsJsonPath: string
  readonly reportMarkdown: string
}

export async function generateSanitizedArtifacts(
  input: SanitizedArtifactsInput,
): Promise<SanitizedArtifactsOutput> {
  await mkdir(input.outputDir, { recursive: true })

  const safePayload = redactUnknown(
    {
      runMeta: input.runMeta,
      verdictSummary: input.verdictSummary,
      coverage: input.coverage,
      findings: input.findings,
      verdicts: input.verdicts,
    },
    input.extraSecrets,
  )

  const findingsJsonPath = join(input.outputDir, 'findings.json')
  await writeFile(findingsJsonPath, `${JSON.stringify(safePayload, null, 2)}\n`, 'utf8')

  const verdictMap = new Map(safePayload.verdicts.map((v) => [v.findingId, v]))
  const lines: string[] = [
    `# Multimodal Fuzz Report (${safePayload.verdictSummary.verdict})`,
    '',
    `- **Run ID**: \`${safePayload.runMeta.runId}\``,
    `- **Model**: \`${safePayload.runMeta.model}\``,
    `- **Target Env**: \`${safePayload.runMeta.targetEnv}\``,
    `- **Steps Executed**: ${safePayload.runMeta.stepsExecuted}`,
    `- **Hard Errors**: ${safePayload.runMeta.hardErrors}`,
    `- **Mandatory Coverage**: ${safePayload.verdictSummary.mandatoryVerified}/${safePayload.verdictSummary.mandatoryTotal} verified (${safePayload.verdictSummary.mandatoryFailed} failed, ${safePayload.verdictSummary.mandatoryIncomplete} incomplete)`,
    '',
  ]

  if (safePayload.verdictSummary.reasons.length > 0) {
    lines.push('## Verdict Reasons', '')
    for (const reason of safePayload.verdictSummary.reasons) {
      lines.push(`- \`${reason}\``)
    }
    lines.push('')
  }

  lines.push('## Coverage Matrix', '', '| Feature Key | Mandatory | Status | Attempts | Summary |', '| --- | --- | --- | ---: | --- |')
  for (const entry of safePayload.coverage) {
    const latestSummary = entry.evidence.at(-1)?.summary ?? (entry.failureReasons.join(', ') || '—')
    lines.push(`| \`${entry.keyId}\` | ${entry.mandatory ? 'yes' : 'no'} | \`${entry.status}\` | ${entry.attempts} | ${latestSummary.replace(/\|/gu, '\\|')} |`)
  }
  lines.push('')

  lines.push('## Findings & Pass 2 Judge Verdicts', '')
  if (safePayload.findings.length === 0) {
    lines.push('_No findings recorded._', '')
  } else {
    for (const finding of safePayload.findings) {
      const verdict = verdictMap.get(finding.id)
      const status = verdict?.status ?? finding.confidence
      const protectedTag = verdict?.protectedByDeterministicInvariant ? ' [deterministic-protected]' : ''
      lines.push(`### [${finding.severity}] ${finding.title} (\`${status}\`${protectedTag})`)
      lines.push(`- **ID**: \`${finding.id}\` | **Origin**: \`${finding.origin}\``)
      lines.push(`- **Summary**: ${finding.summary}`)
      lines.push(`- **Evidence**: ${finding.evidenceSummary}`)
      if (verdict) {
        lines.push(`- **Judge Rationale**: ${verdict.rationale}`)
      }
      lines.push('')
    }
  }

  const reportMarkdown = redactForLlmAndArtifacts(lines.join('\n'), input.extraSecrets)
  const reportPath = join(input.outputDir, 'report.md')
  await writeFile(reportPath, `${reportMarkdown}\n`, 'utf8')

  return {
    reportPath,
    findingsJsonPath,
    reportMarkdown,
  }
}
