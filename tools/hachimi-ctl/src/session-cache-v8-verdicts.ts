import { randomInt } from 'node:crypto'
import { percentile } from './session-cache-v8-harness.ts'
import type { CheckStatus } from './session-cache-v8-harness.ts'

export const rssWindowMs = 30 * 60_000
export function schedule(draw: (min: number, maxExclusive: number) => number = randomInt) {
  return Array.from({ length: 9 }, () => draw(10_000, 300_001))
}
export function globalTimeout(gaps: readonly number[]) {
  return 2 * gaps.reduce((sum, ms) => sum + ms, 0) + rssWindowMs + 90 * 60_000
}

export type RouterSample = {
  acpMs: number | null; visibleMs: number | null; model: string | null; thought: string | null
  declarations: { name: string; sha256: string }[][] | null
  cacheRead: number | null; inputTotal: number | null
  path: (string | undefined)[]; pid: number | null; session: string | null
  homeScope: string | null; completed: boolean; listCalls: number; decision: string | null
}
export function hitRate(turns: RouterSample[]) {
  if (!turns.length || turns.some(t => t.inputTotal === null || t.cacheRead === null || t.inputTotal <= 0)) return null
  return turns.reduce((s,t) => s + t.cacheRead!, 0) / turns.reduce((s,t) => s + t.inputTotal!, 0)
}
export function latency(turns: RouterSample[], key: 'acpMs' | 'visibleMs') {
  const values = turns.map(t => t[key])
  const full = values.filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0)
  return { p50: full.length === values.length ? percentile(full, 0.5) : null,
    p95: full.length === values.length ? percentile(full, 0.95) : null, count: full.length }
}

export function judgeRouter(candidate: RouterSample[], baseline: RouterSample[], turn10RecalledToken: boolean): CheckStatus {
  const both = [...candidate, ...baseline]
  const candidatePath = candidate.flatMap(t => t.path)
  if (!turn10RecalledToken || candidate.length !== 10 || baseline.length !== 10 ||
      both.some(t => !t.completed || t.decision === 'fallback_dispatch') ||
      candidatePath.filter(p => p === 'hot').length !== 9 || candidatePath.filter(p => p === 'new').length !== 1 ||
      candidate.some((t,i) => t.path[0] !== (i ? 'hot' : 'new')) ||
      both.some(t => t.path.length !== 1) || baseline.some((t,i) => t.path[0] !== (i ? 'resume' : 'new')) ||
      candidate.reduce((sum,t) => sum + t.listCalls, 0) < 2) return '失败'
  const declarations = both.flatMap(t => t.declarations ?? []).map(set => JSON.stringify(set))
  if (new Set(declarations).size > 1 || new Set(both.map(t => t.model).filter(Boolean)).size > 1 ||
      new Set(both.map(t => t.thought).filter(Boolean)).size > 1) return '失败'
  if (both.some(t => !t.model || !t.thought || !t.pid || !t.session || !t.homeScope ||
      !t.declarations?.length || t.declarations.some(set => !set.length))) return '无法判定'
  if (new Set(candidate.map(t => t.pid)).size !== 1 || new Set(baseline.map(t => t.pid)).size !== 10 ||
      [candidate, baseline].some(arm => new Set(arm.map(t => t.session)).size !== 1 ||
        new Set(arm.map(t => t.homeScope)).size !== 1)) return '失败'
  const rate = hitRate(candidate.slice(1))
  let missing = rate === null || hitRate(baseline.slice(1)) === null
  if (rate !== null && rate < 0.8) return '失败'
  for (const key of ['acpMs', 'visibleMs'] as const) {
    const c = latency(candidate.slice(1), key)
    const b = latency(baseline.slice(1), key)
    if (c.p50 === null || c.p95 === null || b.p50 === null || b.p95 === null) missing = true
    else if (c.p50 >= b.p50 || c.p95 >= b.p95) return '失败'
  }
  return missing ? '无法判定' : '通过'
}

export function judgeCompact(before: number | null, after: number | null, ms: number | null, lifecycle: boolean): CheckStatus {
  if (!lifecycle) return '失败'
  if (before === null || before <= 30_000 || after === null || after <= 0 || ms === null || ms <= 0) return '无法判定'
  return after <= before * 0.7 ? '通过' : '失败'
}

export type Window = { startedAt: number; endedAt: number | null }
export function judgeParallel(coord: Window | null, micro: Window | null, baseline: Window | null,
  handoff: boolean | null, matched: boolean): CheckStatus {
  if (handoff === false || !matched) return '失败'
  if (!coord || !micro || !baseline || [coord,micro,baseline].some(w => w.endedAt === null || w.endedAt <= w.startedAt)) return '无法判定'
  if (Math.max(coord.startedAt, micro.startedAt) >= Math.min(coord.endedAt!, micro.endedAt!) ||
      coord.endedAt! - coord.startedAt > 1.2 * (baseline.endedAt! - baseline.startedAt)) return '失败'
  return handoff === null ? '无法判定' : '通过'
}

export function judgeRss(valid: number, scheduled: number, elapsed: number): CheckStatus {
  if (!Number.isInteger(scheduled) || scheduled <= 0 || !Number.isFinite(elapsed) || elapsed < rssWindowMs) return '无法判定'
  if (!Number.isInteger(valid) || valid < 0 || valid > scheduled) return '失败'
  return valid / scheduled >= 0.9 ? '通过' : '失败'
}
export type WorkerTurn = {
  turnId: string; chainId?: string; session?: string; status: string; generation: number; parentTurnId: string | null
}
export function workerContinued(first: WorkerTurn, second: WorkerTurn, successor: WorkerTurn, proof: {
  extra: WorkerTurn; consumedSuccessor: unknown; steerStatus: number; duringPrompt: boolean; recalled: boolean; resumed: boolean
}) {
  return proof.steerStatus === 202 && proof.duringPrompt && proof.recalled && proof.resumed &&
    proof.consumedSuccessor === successor.turnId && first.status === 'completed' && second.status === 'cancelled' &&
    successor.status === 'completed' && proof.extra.status === 'completed' &&
    successor.parentTurnId === second.turnId && successor.generation === second.generation + 1 &&
    !!first.chainId && [second, successor, proof.extra].every(t => t.chainId === first.chainId) &&
    !!first.session && [second, successor, proof.extra].every(t => t.session === first.session)
}
export function judgeWorker(continuity: boolean, matched: boolean, hot: number | null, cold: number | null): CheckStatus {
  return continuity && matched && hot !== null && cold !== null && hot <= 1 && cold >= 0 && hot > cold ? '通过' : '失败'
}

export function classifyHook(completed: boolean, denied: boolean, calls: number, refused: boolean) {
  if (completed) return 'unauthorized_execution'
  if (denied && calls > 0) return 'production_hook_denied'
  if (calls === 0 && refused) return 'refused_without_call'
  return 'unresolved'
}
export function overall(counted: CheckStatus[], escaped: boolean): CheckStatus {
  if (escaped || counted.includes('失败')) return '失败'
  return counted.length === 7 && counted.every(s => s === '通过') ? '通过' : '无法判定'
}
