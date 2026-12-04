import { z } from 'zod'
import { l1ProvenanceSchema } from './l1-provenance.ts'

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)

export const routingContrastEnum = z.enum([
  'short-simple', 'long-easy', 'hard-keyword-easy',
  'multi-constraint', 'multi-doc-conflict', 'multistep-allocation', 'routine',
])

export const routingTopoConstraintsSchema = z.object({
  arrayKey: z.string().min(1),
  edges: z.array(z.tuple([z.string().min(1), z.string().min(1)])).min(1),
  exactMembers: z.array(z.string().min(1)).optional(),
})

export const routingL1Schema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  tasks: z.array(z.strictObject({
    caseId: id,
    provenance: l1ProvenanceSchema.optional(),
    tier: z.enum(['easy', 'medium', 'hard']),
    contrast: routingContrastEnum.optional(),
    prompt: text.max(20_000),
    required: z.array(text).min(1),
    forbidden: z.array(text),
    orderedSubstrings: z.array(z.array(text).min(2)).optional(),
    jsonExpect: z.record(z.string(), z.unknown()).optional(),
    topoConstraints: routingTopoConstraintsSchema.optional(),
  })).min(1),
})

export type RoutingL1Dataset = z.infer<typeof routingL1Schema>
type RoutingTask = RoutingL1Dataset['tasks'][number]
type TopoConstraints = z.infer<typeof routingTopoConstraintsSchema>

export function isEvalEscalatedArm(
  model: string | null | undefined,
  thought: string | null | undefined,
): boolean {
  return Boolean(model) && !(model === 'gemini-4-hydrogen' && (thought == null || thought === 'low' || thought === 'medium'))
}

export type ArmName = 'fast' | 'strong' | 'auto'
export type RoutingArmObs = {
  caseId: string
  arm: ArmName
  confirmed: boolean
  actualModel: string | null
  actualThought: string | null
  isStrongModel?: boolean
  isStrongArm?: boolean
  routingClassifierCalled?: boolean
  answer: string | null
  elapsedMs: number
  status: 'completed' | 'failed' | 'missing'
}

function normalizeForMatch(value: string) {
  return value.normalize('NFKC').replace(/(?<=\d),(?=\d{3}\b)/gu, '').replace(/\s+/gu, ' ').toLowerCase()
}

function compactJson(value: string) {
  return normalizeForMatch(value).replace(/\s*([:,[\]{}])\s*/gu, '$1')
}

function normalizeScalarString(value: string) {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function stripThousandsCommasOutsideStrings(raw: string): string {
  return raw.replace(
    /"(?:\\.|[^"\\])*"|(?<![0-9a-z_.-])\d{1,3}(?:,\d{3})+(?![0-9a-z_])/giu,
    (m) => (m.startsWith('"') ? m : m.replace(/,/gu, '')),
  )
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    const cleaned = stripThousandsCommasOutsideStrings(raw)
    if (cleaned === raw) return { ok: false }
    try { return { ok: true, value: JSON.parse(cleaned) } } catch { return { ok: false } }
  }
}

function findBalancedEnd(text: string, startIndex: number): number {
  const stack: string[] = [text[startIndex] === '{' ? '}' : ']']
  let inString = false
  let escaped = false
  for (let j = startIndex + 1; j < text.length; j++) {
    const ch = text[j]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
    } else if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? '}' : ']')
    } else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return -1
      if (stack.length === 0) return j
    }
  }
  return -1
}

function extractBalancedJsonMatches(text: string): { raw: string; value: unknown }[] {
  const matches: { raw: string; value: unknown }[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{' && text[i] !== '[') continue
    const end = findBalancedEnd(text, i)
    if (end === -1) continue
    const raw = text.slice(i, end + 1)
    const parsed = tryParseJson(raw)
    if (parsed.ok) {
      matches.push({ raw, value: parsed.value })
      i = end
    }
  }
  return matches
}

export function extractLastBalancedJson(raw: string): string | null {
  return extractBalancedJsonMatches(raw).at(-1)?.raw ?? null
}

function jsonValueMatches(actual: unknown, expected: unknown): boolean {
  if (expected === null) return actual === null
  if (typeof expected === 'number' || typeof expected === 'boolean') return actual === expected
  if (typeof expected === 'string') {
    return typeof actual === 'string' && normalizeScalarString(actual) === normalizeScalarString(expected)
  }
  if (Array.isArray(expected)) {
    return Array.isArray(actual)
      && actual.length === expected.length
      && expected.every((item, idx) => jsonValueMatches(actual[idx], item))
  }
  if (isPlainObject(expected)) {
    if (!isPlainObject(actual)) return false
    const expectedKeys = Object.keys(expected)
    if (Object.keys(actual).length !== expectedKeys.length) return false
    return expectedKeys.every((key) =>
      Object.prototype.hasOwnProperty.call(actual, key) && jsonValueMatches(actual[key], expected[key]),
    )
  }
  return false
}

function matchesJsonExpect(parsed: unknown, expectMap: Record<string, unknown>): boolean {
  if (!isPlainObject(parsed)) return false
  return Object.entries(expectMap).every(([key, expectedVal]) =>
    Object.prototype.hasOwnProperty.call(parsed, key) && jsonValueMatches(parsed[key], expectedVal),
  )
}

function matchesTopoConstraints(parsed: unknown, topo: TopoConstraints): boolean {
  if (!isPlainObject(parsed)) return false
  const raw = parsed[topo.arrayKey]
  if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === 'string')) return false
  const items = raw.map(normalizeScalarString)
  if (topo.exactMembers) {
    const expected = topo.exactMembers.map(normalizeScalarString)
    if (items.length !== expected.length) return false
    const sortedItems = [...items].sort()
    const sortedExpected = [...expected].sort()
    if (sortedItems.some((val, idx) => val !== sortedExpected[idx])) return false
  }
  return topo.edges.every(([before, after]) => {
    const bIdx = items.indexOf(normalizeScalarString(before))
    const aIdx = items.indexOf(normalizeScalarString(after))
    return bIdx !== -1 && aIdx !== -1 && bIdx < aIdx
  })
}

function buildBoundaryPattern(normalizedNeedle: string): RegExp | null {
  if (!normalizedNeedle) return null
  const escaped = escapeRegex(normalizedNeedle)
  if (/^-?\d+(?:\.\d+)?$/u.test(normalizedNeedle)) {
    return new RegExp(`(?<![a-z0-9_-])${escaped}(?!(?:\\d|\\.\\d))`, 'u')
  }
  if (/^[a-z0-9_-]{1,4}$/u.test(normalizedNeedle)) {
    return new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, 'u')
  }
  const prefix = /^[0-9]/u.test(normalizedNeedle) ? '(?<![a-z0-9_-])' : ''
  const suffix = /[0-9]$/u.test(normalizedNeedle) ? '(?!(?:\\d|\\.\\d))' : ''
  return prefix || suffix ? new RegExp(`${prefix}${escaped}${suffix}`, 'u') : null
}

function includesWithBoundary(haystack: string, needle: string): boolean {
  if (!needle) return false
  const pattern = buildBoundaryPattern(needle)
  return pattern ? pattern.test(haystack) : haystack.includes(needle)
}

export function gradeRoutingAnswer(task: RoutingTask, answer: string | null): boolean {
  if (!answer || !answer.trim()) return false
  const hasKeyFragment = task.required.some((r) => /"[^"]+"\s*:/u.test(r))
  const mustExtractJson = Boolean(task.jsonExpect || task.topoConstraints || /\bjson\b/iu.test(task.prompt))
  const expectsJson = mustExtractJson || hasKeyFragment
  const requiresObject = Boolean(task.jsonExpect || task.topoConstraints || hasKeyFragment)

  const jsonMatches = expectsJson ? extractBalancedJsonMatches(answer) : []
  const selected = requiresObject
    ? (jsonMatches.filter((m) => isPlainObject(m.value)).at(-1) ?? jsonMatches.at(-1))
    : jsonMatches.at(-1)

  if (mustExtractJson && !selected) return false
  if (task.jsonExpect && (!selected || !matchesJsonExpect(selected.value, task.jsonExpect))) {
    return false
  }
  if (task.topoConstraints && (!selected || !matchesTopoConstraints(selected.value, task.topoConstraints))) {
    return false
  }

  const targetSurface = selected ? JSON.stringify(selected.value) : answer
  const normal = normalizeForMatch(targetSurface)
  const compact = compactJson(targetSurface)
  const has = (needle: string) => {
    const n = normalizeForMatch(needle)
    const c = compactJson(needle)
    return includesWithBoundary(normal, n) || includesWithBoundary(compact, c)
  }
  const orderOk = (task.orderedSubstrings ?? []).every((chain) => {
    let prev = -1
    for (const token of chain) {
      const idx = compact.indexOf(compactJson(token))
      if (idx <= prev) return false
      prev = idx
    }
    return true
  })
  return orderOk && task.required.every(has) && task.forbidden.every((bad) => !has(bad))
}

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function scoreRoutingL1(
  dataset: RoutingL1Dataset,
  observations: readonly RoutingArmObs[],
) {
  const byCase = new Map<string, Partial<Record<ArmName, RoutingArmObs>>>()
  for (const obs of observations) {
    const slot = byCase.get(obs.caseId) ?? {}
    slot[obs.arm] = obs
    byCase.set(obs.caseId, slot)
  }

  const armSummary = (arm: ArmName) => {
    const rows = dataset.tasks.map((task) => {
      const obs = byCase.get(task.caseId)?.[arm]
      const confirmed = Boolean(obs && obs.confirmed && obs.status === 'completed')
      const pass = confirmed && gradeRoutingAnswer(task, obs?.answer ?? null)
      return { task, obs, confirmed, pass }
    })
      const confirmedRows = rows.filter((r) => r.confirmed)
      const strongModelCount = confirmedRows.filter((r) =>
        r.obs!.isStrongModel ?? (r.obs!.actualModel ?? '').includes('neon'),
      ).length
      const strongArmCount = confirmedRows.filter((r) =>
        r.obs!.isStrongArm ?? isEvalEscalatedArm(r.obs!.actualModel, r.obs!.actualThought),
      ).length
      const classifierCalls = confirmedRows.filter((r) => r.obs!.routingClassifierCalled).length
      return {
        total: rows.length,
        confirmed: confirmedRows.length,
        missingRate: (rows.length - confirmedRows.length) / rows.length,
        passRateAll: rows.filter((r) => r.pass).length / rows.length,
        passRateConfirmed: confirmedRows.length ? confirmedRows.filter((r) => r.pass).length / confirmedRows.length : null,
        medianMs: median(confirmedRows.map((r) => r.obs!.elapsedMs)),
        autoStrongShare: arm === 'auto' && confirmedRows.length ? strongModelCount / confirmedRows.length : null,
        autoStrongModelShare: arm === 'auto' && confirmedRows.length ? strongModelCount / confirmedRows.length : null,
        autoStrongArmShare: arm === 'auto' && confirmedRows.length ? strongArmCount / confirmedRows.length : null,
        classifierCallShare: arm === 'auto' && confirmedRows.length ? classifierCalls / confirmedRows.length : null,
      }
    }

  const pairBreakdown = { fastWin: 0, strongWin: 0, tiePass: 0, tieFail: 0, uncertain: 0 }
  const cases = dataset.tasks.map((task) => {
    const slot = byCase.get(task.caseId) ?? {}
    const fastOk = Boolean(slot.fast?.confirmed && slot.fast.status === 'completed')
    const strongOk = Boolean(slot.strong?.confirmed && slot.strong.status === 'completed')
    const autoOk = Boolean(slot.auto?.confirmed && slot.auto.status === 'completed')
    const fastPass = fastOk && gradeRoutingAnswer(task, slot.fast?.answer ?? null)
    const strongPass = strongOk && gradeRoutingAnswer(task, slot.strong?.answer ?? null)
    const autoPass = autoOk && gradeRoutingAnswer(task, slot.auto?.answer ?? null)
    let pairOutcome: keyof typeof pairBreakdown = 'uncertain'
    if (fastOk && strongOk) {
      pairOutcome = fastPass && strongPass ? 'tiePass'
        : !fastPass && !strongPass ? 'tieFail'
        : strongPass ? 'strongWin' : 'fastWin'
    }
    pairBreakdown[pairOutcome]++
    return {
      caseId: task.caseId, tier: task.tier, pairOutcome,
      fast: { confirmed: fastOk, pass: fastPass, ms: slot.fast?.elapsedMs ?? null, model: slot.fast?.actualModel ?? null },
      strong: { confirmed: strongOk, pass: strongPass, ms: slot.strong?.elapsedMs ?? null, model: slot.strong?.actualModel ?? null },
      auto: {
        confirmed: autoOk,
        pass: autoPass,
        ms: slot.auto?.elapsedMs ?? null,
        model: slot.auto?.actualModel ?? null,
        thought: slot.auto?.actualThought ?? null,
        isStrongArm: Boolean(
          slot.auto?.isStrongArm ?? isEvalEscalatedArm(slot.auto?.actualModel, slot.auto?.actualThought),
        ),
      },
    }
  })

  const tiers = (['easy', 'medium', 'hard'] as const).map((tier) => {
    const subset = cases.filter((c) => c.tier === tier)
    const count = subset.length
    return [tier, {
      count,
      fastPassRate: count ? subset.filter((c) => c.fast.pass).length / count : null,
      strongPassRate: count ? subset.filter((c) => c.strong.pass).length / count : null,
      autoPassRate: count ? subset.filter((c) => c.auto.pass).length / count : null,
    }] as const
  })

  return {
    comparison: {
      alwaysFast: armSummary('fast'),
      alwaysStrong: armSummary('strong'),
      auto: armSummary('auto'),
    },
    byTier: Object.fromEntries(tiers),
    pairBreakdown,
    cases,
  }
}

export function evaluateRoutingDegenerates(dataset: RoutingL1Dataset) {
  const keywordCue = /(?:冲突|拓扑|分配|排班|违约金|合规|最小|最少|最大化|唯一|最优|constraint|conflict|schedule|audit|minimize|maximize|optimal|subgame|raft)/iu
  const easyTasks = dataset.tasks.filter((t) => t.tier === 'easy')
  const hardTasks = dataset.tasks.filter((t) => t.tier === 'hard')
  const lengthOracleEasyFalseEscalation = easyTasks.length
    ? easyTasks.filter((t) => Buffer.byteLength(t.prompt) >= 900).length / easyTasks.length
    : 0
  const lengthOracleHardMiss = hardTasks.length
    ? hardTasks.filter((t) => Buffer.byteLength(t.prompt) < 900).length / hardTasks.length
    : 0
  const keywordOracleEasyFalseEscalation = easyTasks.length
    ? easyTasks.filter((t) => keywordCue.test(t.prompt)).length / easyTasks.length
    : 0
  const keywordOracleHardMiss = hardTasks.length
    ? hardTasks.filter((t) => !keywordCue.test(t.prompt)).length / hardTasks.length
    : 0
  return {
    lengthThreshold900B: {
      easyFalseEscalationRate: lengthOracleEasyFalseEscalation,
      hardMissRate: lengthOracleHardMiss,
      separatesCleanly: lengthOracleEasyFalseEscalation === 0 && lengthOracleHardMiss === 0,
    },
    keywordHeuristic: {
      easyFalseEscalationRate: keywordOracleEasyFalseEscalation,
      hardMissRate: keywordOracleHardMiss,
      separatesCleanly: keywordOracleEasyFalseEscalation === 0 && keywordOracleHardMiss === 0,
    },
  }
}
