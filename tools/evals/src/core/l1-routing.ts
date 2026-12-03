import { z } from 'zod'

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)

export const routingL1Schema = z.strictObject({
  version: z.literal(1),
  tasks: z.array(z.strictObject({
    caseId: id,
    tier: z.enum(['easy', 'medium', 'hard']),
    prompt: text,
    required: z.array(text).min(1),
    forbidden: z.array(text),
  })).min(1),
})

export type RoutingL1Dataset = z.infer<typeof routingL1Schema>

export type ArmName = 'fast' | 'strong' | 'auto'
export type RoutingArmObs = {
  caseId: string
  arm: ArmName
  confirmed: boolean
  actualModel: string | null
  actualThought: string | null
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

export function gradeRoutingAnswer(task: RoutingL1Dataset['tasks'][number], answer: string | null): boolean {
  if (!answer || !answer.trim()) return false
  const normal = normalizeForMatch(answer)
  const compact = compactJson(answer)
  const has = (needle: string) => {
    const n = normalizeForMatch(needle)
    const c = compactJson(needle)
    return normal.includes(n) || compact.includes(c)
  }
  return task.required.every(has) && task.forbidden.every((bad) => !has(bad))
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
    return {
      total: rows.length,
      confirmed: confirmedRows.length,
      missingRate: (rows.length - confirmedRows.length) / rows.length,
      passRateAll: rows.filter((r) => r.pass).length / rows.length,
      passRateConfirmed: confirmedRows.length ? confirmedRows.filter((r) => r.pass).length / confirmedRows.length : null,
      medianMs: median(confirmedRows.map((r) => r.obs!.elapsedMs)),
      autoStrongShare: arm === 'auto' && confirmedRows.length
        ? confirmedRows.filter((r) => (r.obs!.actualModel ?? '').includes('neon')).length / confirmedRows.length
        : null,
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
      auto: { confirmed: autoOk, pass: autoPass, ms: slot.auto?.elapsedMs ?? null, model: slot.auto?.actualModel ?? null, thought: slot.auto?.actualThought ?? null },
    }
  })

  return {
    comparison: {
      alwaysFast: armSummary('fast'),
      alwaysStrong: armSummary('strong'),
      auto: armSummary('auto'),
    },
    pairBreakdown,
    cases,
  }
}
