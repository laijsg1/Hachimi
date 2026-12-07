import { chmod, lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { taskChainId } from '../db/task-chains.ts'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import type { TurnV2 } from '@hachimi/protocol'
import type { prepareProjectExecution } from '../acp/project-execution.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import { findTaskThread, setTaskThreadDirectory } from '../db/task-threads.ts'
import { readTakeoverResumeContext } from '../db/desktop-takeover.ts'
import { readTurnInput } from '../db/primary-tasks.ts'
import type { WorkerContext } from './primary-worker.ts'
import { desktopManifest } from './worker-tools.ts'

const safeScopeSegment = /^[A-Za-z0-9_-]{1,128}$/u

export async function removeWorkerReportDir(workspace: string, reportScope: string | null | undefined) {
  if (!reportScope || !safeScopeSegment.test(reportScope)) return
  try {
    const root = join(await realpath(workspace), '.hachimi-worker')
    if (!(await lstat(root)).isDirectory()) throw new Error('worker_directory_invalid')
    await rm(join(root, reportScope), { recursive: true, force: true })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
}

export async function prepareWorkerAttempt(ctx: WorkerContext, task: TurnV2, signal: AbortSignal, attemptNo: number, replacement = false) {
  const { db, workspace, desktop } = ctx
  const input = readTurnInput(db, task.id)
  const compact = input.operationKind === 'compact'
  const reportScope = attemptNo === 1 && !replacement ? task.id : randomUUID()
  const directory = join(workspace, 'reports', reportScope)
  const desktopBridge = !compact && input.allowDesktop && task.source === 'worker' && ctx.desktopAutomationEnabled ? ctx.desktopBridge : undefined
  const takeoverResume = task.source === 'worker' && Boolean(readTakeoverResumeContext(db, task.id))
  const browser = desktopBridge && desktop && ctx.broker
    ? await desktopManifest(desktopBridge, desktop, signal, input.desktop || takeoverResume) : undefined
  const executor = !compact && (input.desktop || (browser && !ctx.scopedReports)) ? ctx.desktopExecutor ?? ctx.executor : ctx.executor
  const thread = findTaskThread(db, task.sessionId)
  const projectExecution = thread && ctx.projectExecutor && ctx.projectExecution
  if (thread?.cwd && !projectExecution) return { error: 'project_execution_unavailable' } as const
  let project = projectExecution && { cwd: thread.cwd ?? projectExecution.defaultCwd, reportScope }
  if (project && projectExecution) {
    try {
      project = { cwd: projectExecution.directory(project.cwd).cwd, reportScope }
    } catch {
      const candidates = [projectExecution.defaultCwd, projectExecution.workspace]
        .filter((dir, index, all) => dir !== project!.cwd && all.indexOf(dir) === index)
      let recovered: { cwd: string; reportScope: string } | undefined
      for (const candidate of candidates) {
        try {
          const resolved = projectExecution.directory(candidate)
          recovered = { cwd: resolved.cwd, reportScope }
          if (setTaskThreadDirectory(db, task.sessionId, resolved.cwd, resolved.branchLabel, Date.now())) {
            ctx.threadHooks?.publish(task.sessionId)
          }
          break
        } catch {}
      }
      if (!recovered) return { error: 'invalid_project_directory' } as const
      project = recovered
    }
  }
  const activeExecutor = project ? ctx.projectExecutor! : executor
  const chainId = task.source === 'worker' && ctx.sessionCache && activeExecutor.sessionCacheBackend ? taskChainId(db, task.id) : undefined
  const nativeScoped = !project && activeExecutor === ctx.executor && ctx.scopedReports && Boolean(activeExecutor.sessionCacheBackend)
  const stableDirectory = (chainId || nativeScoped) && !project ? join(await realpath(workspace), '.hachimi-worker', chainId ?? reportScope) : undefined
  async function ensureDirectory() {
    if (!stableDirectory) return
    await mkdir(stableDirectory, { recursive: true, mode: activeExecutor.sessionCacheBackend === 'socket' ? 0o770 : 0o700 })
    if (await realpath(stableDirectory) !== stableDirectory) throw new Error('worker_stable_directory_invalid')
    if (activeExecutor.sessionCacheBackend === 'socket') {
      await chmod(stableDirectory, 0o2770).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'EPERM') return chmod(stableDirectory, 0o770)
        throw error
      })
    }
  }
  if (chainId && ctx.sessionCache) {
    try {
      await ctx.sessionCache.withChainDirLock(chainId, () => ctx.sessionCache!.prepareChainDir(chainId, task.id, ensureDirectory, () => true))
    } catch (error) {
      if (error instanceof Error && error.message === '上一会话的草稿尚未清理') return { error: error.message } as const
      throw error
    }
  } else await ensureDirectory()
  if (chainId || nativeScoped) await mkdir(join(workspace, 'reports'), { recursive: true, mode: 0o750 })
  const cwd = stableDirectory ?? (project ? project.cwd : executor === ctx.desktopExecutor && !ctx.fake ? workspace : directory)
  function syncDirectory(path: string) {
    if (!project || !projectExecution) return
    try {
      const work = projectExecution.repository(isAbsolute(path) ? path : resolve(project.cwd, path))
      if (work && setTaskThreadDirectory(db, task.sessionId, work.cwd, work.branchLabel, Date.now())) ctx.threadHooks?.publish(task.sessionId)
    } catch {}
  }
  async function cleanup() {
    if (!chainId && nativeScoped && !project) await removeWorkerReportDir(workspace, reportScope)
  }
  try {
    if (project) syncDirectory(project.cwd)
    if (!project && cwd === directory && (!ctx.scopedReports || executor !== ctx.executor)) await mkdir(directory, { recursive: true, mode: 0o750 })
    signal.throwIfAborted()
  } catch (error) {
    await cleanup().catch(() => undefined)
    throw error
  }
  return { input, reportScope, directory, browser, executor, thread, projectExecution, project, activeExecutor, cwd, syncDirectory, chainId, nativeScoped, cleanup, ensureDirectory }
}
