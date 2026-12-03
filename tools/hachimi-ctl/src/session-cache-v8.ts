import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runIsolatedCommand } from './isolated-process.ts'
import { configureSmokeProxy } from './smoke-proxy.ts'
import type { Runtime } from './session-cache-runtime.ts'
import { createEvidenceDirectory, writeResult, type Experiment } from './session-cache-v8-evidence.ts'
import { check2, check8 } from './session-cache-v8-gates.ts'
import { safeError, type CheckStatus } from './session-cache-v8-harness.ts'
import { check1, check3, check6 } from './session-cache-v8-router.ts'
import { checkPrivacy } from './session-cache-v8-privacy.ts'
import { check5 } from './session-cache-v8-parallel.ts'
import { check7 } from './session-cache-v8-worker.ts'
import { globalTimeout, overall, schedule, rssWindowMs } from './session-cache-v8-verdicts.ts'

export async function probeV8(runtime: Runtime, version?: string) {
  const gaps = schedule()
  const timeoutMs = globalTimeout(gaps)
  const interrupt = new AbortController()
  const signal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(timeoutMs)])
  const evidenceDir = await createEvidenceDirectory()
  const parentDir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-v8-')))
  const keep = process.env.HACHIMI_V8_KEEP === '1'
  const checks: Record<string, { status: CheckStatus; measurements: Record<string, unknown> }> = {}
  const meta = { agyVersion: version ?? null, gitCommit: null as string | null,
    startedAt: new Date().toISOString(), monotonicTimeOriginMs: performance.timeOrigin,
    gaps, timeoutMs, evidenceDir, retainedDirectory: keep ? parentDir : null }
  let proxy: Awaited<ReturnType<typeof configureSmokeProxy>> | undefined
  async function run(label: string, budget: number, fn: (ctx: Experiment) => Promise<{ status: CheckStatus }>, parent = evidenceDir) {
    signal.throwIfAborted()
    const directory = join(parent, label)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const measurements: Record<string, unknown> = {}
    let result
    try {
      result = await fn({ runtime, parentDir, evidenceDir: directory, keep, measurements,
        signal: AbortSignal.any([signal, AbortSignal.timeout(budget)]) })
    } catch (e) {
      result = { status: '无法判定' as const, detail: safeError(e, runtime, [parentDir]) }
    }
    return { ...result, measurements }
  }
  const stop = () => interrupt.abort(new Error('v8_interrupted'))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    await writeResult(evidenceDir, { ...meta, checks, complete: false })
    const git = await runIsolatedCommand('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('../../../', import.meta.url)), signal })
    if (git.exitCode !== 0 || !/^[0-9a-f]{40,64}$/u.test(git.output)) throw new Error('v8_git_revision_unavailable')
    meta.gitCommit = git.output
    meta.agyVersion ??= (await runtime.command(['--version'], runtime.cwd)).output
    proxy = await configureSmokeProxy(signal)
    await writeResult(evidenceDir, { ...meta, checks, complete: false })
    async function check(label: string, fn: (ctx: Experiment) => Promise<{ status: CheckStatus }>, budget = 8 * 60_000) {
      process.stderr.write('[V8] ' + label + '\n')
      checks[label] = await run(label, budget, fn)
      await writeResult(evidenceDir, { ...meta, checks, complete: false })
    }
    await check('routerResidentTenTurns', ctx => check1(ctx, gaps), 2 * gaps.reduce((a,b) => a + b, 0) + 25 * 60_000)
    await check('lateCallBetweenTurns', check2)
    await check('idleCompact', check3)
    await check('privacyInvalidation', async ctx => {
      const forgotten = await run('forget', 3 * 60_000, c => checkPrivacy(c, false), ctx.evidenceDir)
      const cancelledExposure = await run('cancel-first-exposure', 3 * 60_000, c => checkPrivacy(c, true), ctx.evidenceDir)
      const statuses = [forgotten.status, cancelledExposure.status]
      return { status: statuses.includes('失败') ? '失败' : statuses.includes('无法判定') ? '无法判定' : '通过', forgotten, cancelledExposure }
    })
    await check('parallelMicro', check5)
    await check('memoryRss', check6, rssWindowMs + 5 * 60_000)
    await check('workerContinuation', check7)
    const counted = Object.values(checks).map(c => c.status)
    await check('zeroToolHook', check8)
    const escaped = checks.zeroToolHook!.measurements.unauthorizedExecution === true ||
      checks.zeroToolHook!.measurements.outcome === 'unauthorized_execution'
    const result = { ...meta, ...checks, proxyDetected: proxy.detected, complete: true, counted: counted.length,
      passed: counted.filter(s => s === '通过').length, decision: overall(counted, escaped) }
    await writeResult(evidenceDir, result)
    return result
  } catch (error) {
    await writeResult(evidenceDir, { ...meta, checks, complete: false, detail: safeError(error, runtime, [parentDir]) })
    throw error
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    proxy?.restore()
    if (!keep) await rm(parentDir, { recursive: true, force: true })
  }
}
