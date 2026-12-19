import { request as httpRequest } from 'node:http'
import type { MessageV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { hasGatewayBusyActivity, insertUpdaterNotice } from '../db/vps-updater.ts'

export type UpdaterReleaseMeta = {
  jobId: string | null
  source: string
  commit: string | null
  branch: string | null
  treeSha256: string | null
  deployedAtMs: number | null
}

export type UpdaterRollbackMeta = {
  jobId: string
  commit: string | null
  branch: string | null
  treeSha256: string | null
  deployedTreeSha256: string | null
  migrationChanged: boolean
  desktopDaemonChanged: boolean
  acpChanged: boolean
  createdAtMs: number | null
  stale: boolean
}

export type UpdaterSystemdDriftIssue = {
  unit: string
  kind: string
  detail?: string
}

export type UpdaterSystemdDrift = {
  verified: boolean
  systemdMajor?: number | null
  drifted: boolean
  reason?: string
  issues: UpdaterSystemdDriftIssue[]
}

export type UpdaterStatus = {
  available: boolean
  busy: boolean
  activeJobId: string | null
  currentRelease: UpdaterReleaseMeta | null
  rollbackAvailable: boolean
  rollbackMeta: UpdaterRollbackMeta | null
  lastJob: UpdaterJob | null
  systemdDrift?: UpdaterSystemdDrift
}

export type StageChangedFile = {
  path: string
  change: 'added' | 'modified' | 'deleted'
}

export type StageResult = {
  stageId: string
  expiresAtMs: number
  sourceDir: string
  gitInfo: { branch: string | null; commit: string | null }
  treeSha256: string
  changedFiles: StageChangedFile[]
  webChanged: boolean
  serverChanged: boolean
  migrationChanged: boolean
  desktopDaemonChanged: boolean
  acpChanged: boolean
  sensitiveAreas: string[]
  skippedProtectedPaths: string[]
  requiresHostDeployPaths?: string[]
  driftWarning: boolean
}

export type UpdaterJob = {
  id: string
  kind: 'apply' | 'rollback'
  state: 'building' | 'ready' | 'switching' | 'verifying' | 'succeeded' | 'failed' | 'rolled_back' | 'rollback_failed'
  stageId: string | null
  sessionId: string | null
  turnId: string | null
  summary: string | null
  sourceDir?: string
  gitInfo?: { branch: string | null; commit: string | null }
  treeSha256?: string | null
  changedFiles?: StageChangedFile[]
  webChanged?: boolean
  serverChanged?: boolean
  migrationChanged?: boolean
  desktopDaemonChanged?: boolean
  acpChanged?: boolean
  sensitiveAreas?: string[]
  requiresHostDeployPaths?: string[]
  acked: boolean
  error?: string | null
  logs?: string | null
  createdAtMs: number
  readyAtMs?: number
  finishedAtMs?: number
  updatedAtMs: number
}

export class VpsUpdaterHttpError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: unknown

  constructor(status: number, code: string, message?: string, details?: unknown) {
    super(message || code)
    this.name = 'VpsUpdaterHttpError'
    this.status = status
    this.code = code
    this.details = details
  }
}

type RequestOptions = {
  method: 'GET' | 'POST' | 'DELETE'
  path: string
  body?: unknown
  timeoutMs?: number
  signal?: AbortSignal
}

function unixRequest<T>(socketPath: string, { method, path, body, timeoutMs = 60_000, signal }: RequestOptions): Promise<T> {
  return new Promise((resolveReq, rejectReq) => {
    if (signal?.aborted) {
      rejectReq(new VpsUpdaterHttpError(499, 'updater_aborted', '更新服务请求已取消'))
      return
    }
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    const req = httpRequest({
      socketPath,
      path,
      method,
      timeout: timeoutMs,
      signal,
      headers: payload !== undefined
        ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
        : undefined,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let parsed: Record<string, unknown> = {}
        if (raw) {
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>
          } catch {
            rejectReq(new VpsUpdaterHttpError(res.statusCode ?? 500, 'invalid_updater_response', raw))
            return
          }
        }
        const status = res.statusCode ?? 500
        if (status >= 200 && status < 300) {
          resolveReq(parsed as T)
        } else {
          const code = typeof parsed.error === 'string' ? parsed.error : `http_${status}`
          const message = typeof parsed.message === 'string' ? parsed.message : code
          rejectReq(new VpsUpdaterHttpError(status, code, message, parsed.details))
        }
      })
    })
    req.on('timeout', () => {
      req.destroy(new VpsUpdaterHttpError(504, 'updater_timeout', '更新服务请求超时'))
    })
    req.on('error', (error: unknown) => {
      if (error instanceof VpsUpdaterHttpError) rejectReq(error)
      else rejectReq(new VpsUpdaterHttpError(503, 'updater_unavailable', error instanceof Error ? error.message : String(error)))
    })
    if (payload !== undefined) req.end(payload)
    else req.end()
  })
}

export function formatJobOutcomeMessage(job: UpdaterJob): string {
  const action = job.kind === 'rollback' ? 'VPS 在线回滚' : 'VPS 在线更新'
  const shortSha = job.treeSha256 ? job.treeSha256.slice(0, 12) : '未知'
  const refParts = [
    job.gitInfo?.branch ? `分支 ${job.gitInfo.branch}` : null,
    job.gitInfo?.commit ? `提交 ${job.gitInfo.commit.slice(0, 12)}` : null,
    `tree ${shortSha}`,
  ].filter(Boolean).join('，')

  let headline: string
  switch (job.state) {
    case 'succeeded':
      headline = `${action}已成功上线并通过 15 秒稳定性健康检查。`
      break
    case 'rolled_back':
      headline = `${action}验证失败，已自动回滚至上一稳定版本。`
      break
    case 'rollback_failed':
      headline = `${action}失败且自动回滚未完全恢复，请尽快通过 SSH 检查服务状态。`
      break
    default:
      headline = `${action}未能完成（状态：${job.state}）。`
      break
  }

  const lines = [headline, `版本信息：${refParts}`]
  if (job.summary) lines.push(`变更摘要：${job.summary}`)
  if (job.migrationChanged && job.state === 'rolled_back') {
    lines.push('数据库迁移说明：已同步将 SQLite 数据库恢复至更新前快照。')
  }
  if (job.requiresHostDeployPaths && job.requiresHostDeployPaths.length > 0) {
    const preview = job.requiresHostDeployPaths.slice(0, 8).join(', ')
    const suffix = job.requiresHostDeployPaths.length > 8 ? ` 等 ${job.requiresHostDeployPaths.length} 项` : ''
    lines.push(`⚠️ 宿主机部署提醒：以下 deploy/ 文件无法通过在线更新同步，请后续通过 SSH 安装并重载服务：${preview}${suffix}`)
  }
  if (job.error) lines.push(`原因：${job.error}`)
  if (job.logs) {
    const tail = job.logs.trim().split(/\r?\n/u).slice(-12).join('\n')
    if (tail) lines.push(`日志摘要：\n${tail}`)
  }
  return lines.join('\n')
}

export type CreateVpsUpdaterOptions = {
  socketPath: string
  db: ReturnType<typeof openDatabase>
  runEpoch: string
  primarySessionId: string
  shutdown: AbortSignal
  onTimelineMessage: (message: MessageV2) => void
  pollIntervalMs?: number
  idleWaitNoticeMs?: number
  isBusy?: () => boolean
}

const terminalStates = new Set<UpdaterJob['state']>(['succeeded', 'failed', 'rolled_back', 'rollback_failed'])

export function createVpsUpdater(opts: CreateVpsUpdaterOptions) {
  const pollIntervalMs = opts.pollIntervalMs ?? 2000
  const idleWaitNoticeMs = opts.idleWaitNoticeMs ?? 90_000
  const checkBusy = opts.isBusy ?? (() => hasGatewayBusyActivity(opts.db, Date.now(), opts.runEpoch))
  const watchedTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const readySince = new Map<string, number>()
  const waitNotified = new Set<string>()
  const committingJobs = new Set<string>()
  let reconcileInFlight: Promise<void> | undefined
  let reconcilePending = false

  function request<T>(reqOpts: RequestOptions) {
    return unixRequest<T>(opts.socketPath, reqOpts)
  }

  function deliverNotice(targetSessionId: string | null, localId: string, text: string) {
    const { inserted, message } = insertUpdaterNotice(opts.db, {
      targetSessionId,
      fallbackSessionId: opts.primarySessionId,
      localId,
      text,
      now: Date.now(),
    })
    if (inserted) opts.onTimelineMessage(message)
  }

  async function reconcilePass() {
    // Check /status BEFORE /jobs?unacked=1 so a job finishing between calls is never missed by both.
    const status = await request<UpdaterStatus>({ method: 'GET', path: '/status' }).catch(() => null)
    if (status?.busy && status.activeJobId && !watchedTimers.has(status.activeJobId)) {
      watchJob(status.activeJobId)
    }
    if (opts.shutdown.aborted) return
    const { jobs } = await request<{ jobs: UpdaterJob[] }>({ method: 'GET', path: '/jobs?unacked=1' })
    for (const job of jobs) {
      if (opts.shutdown.aborted) return
      if (!terminalStates.has(job.state)) continue
      deliverNotice(job.sessionId, `updater:${job.id}`, formatJobOutcomeMessage(job))
      await request({ method: 'POST', path: `/jobs/${encodeURIComponent(job.id)}/ack` })
    }
  }

  function reconcileUnacked(): Promise<void> {
    if (opts.shutdown.aborted) return Promise.resolve()
    if (reconcileInFlight) {
      reconcilePending = true
      return reconcileInFlight
    }
    reconcileInFlight = (async () => {
      try {
        do {
          reconcilePending = false
          await reconcilePass()
        } while (reconcilePending && !opts.shutdown.aborted)
      } finally {
        reconcilePending = false
        reconcileInFlight = undefined
      }
    })()
    return reconcileInFlight
  }

  let startupRetryTimer: ReturnType<typeof setTimeout> | undefined
  function reconcileOnStartup(attempt = 0) {
    if (opts.shutdown.aborted) return
    void reconcileUnacked().catch(() => {
      if (opts.shutdown.aborted || attempt >= 3) return
      startupRetryTimer = setTimeout(() => reconcileOnStartup(attempt + 1), 5000)
      startupRetryTimer.unref?.()
    })
  }

  function stopWatching(jobId: string) {
    const timer = watchedTimers.get(jobId)
    if (timer) clearTimeout(timer)
    watchedTimers.delete(jobId)
    readySince.delete(jobId)
    waitNotified.delete(jobId)
    committingJobs.delete(jobId)
  }

  function scheduleWatch(jobId: string, delayMs: number) {
    if (opts.shutdown.aborted) return
    const existing = watchedTimers.get(jobId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      void pollJob(jobId).catch(() => {
        if (!opts.shutdown.aborted) scheduleWatch(jobId, pollIntervalMs)
      })
    }, delayMs)
    timer.unref?.()
    watchedTimers.set(jobId, timer)
  }

  async function pollJob(jobId: string) {
    if (opts.shutdown.aborted) {
      stopWatching(jobId)
      return
    }
    const job = await request<UpdaterJob>({ method: 'GET', path: `/jobs/${encodeURIComponent(jobId)}` })
    if (terminalStates.has(job.state)) {
      stopWatching(jobId)
      await reconcileUnacked()
      return
    }
    if (job.state === 'ready' && !committingJobs.has(jobId)) {
      const firstReady = readySince.get(jobId) ?? Date.now()
      readySince.set(jobId, firstReady)
      if (!checkBusy()) {
        committingJobs.add(jobId)
        try {
          await new Promise<void>((resolveTick) => setImmediate(resolveTick))
          if (opts.shutdown.aborted || checkBusy()) {
            committingJobs.delete(jobId)
          } else {
            await request({ method: 'POST', path: `/jobs/${encodeURIComponent(jobId)}/commit` })
          }
        } catch (error) {
          committingJobs.delete(jobId)
          if (!(error instanceof VpsUpdaterHttpError && error.code === 'job_not_ready')) throw error
        }
      } else if (!waitNotified.has(jobId) && Date.now() - firstReady >= idleWaitNoticeMs) {
        waitNotified.add(jobId)
        deliverNotice(
          job.sessionId,
          `updater-wait:${job.id}`,
          'VPS 在线更新已完成预构建并准备就绪，当前仍有运行中任务或待审批请求，将在空闲窗口自动重启切换。',
        )
      }
    }
    if (!opts.shutdown.aborted) scheduleWatch(jobId, pollIntervalMs)
  }

  function watchJob(jobId: string) {
    scheduleWatch(jobId, pollIntervalMs)
  }

  return {
    status: () => request<UpdaterStatus>({ method: 'GET', path: '/status' }),
    stage: (sourceDir: string, signal?: AbortSignal) => request<StageResult>({ method: 'POST', path: '/stage', body: { sourceDir }, signal }),
    deleteStage: (stageId: string) => request<{ deleted: boolean }>({ method: 'DELETE', path: `/stage/${encodeURIComponent(stageId)}` }),
    async apply(params: { stageId: string; sessionId: string | null; turnId: string | null; summary?: string }) {
      const res = await request<{ jobId: string; state: string }>({ method: 'POST', path: '/apply', body: params })
      watchJob(res.jobId)
      return res
    },
    async rollback(params: { sessionId: string | null; turnId: string | null; summary?: string; expectedJobId?: string }) {
      const res = await request<{ jobId: string; state: string }>({ method: 'POST', path: '/rollback', body: params })
      watchJob(res.jobId)
      return res
    },
    commit: (jobId: string) => request<{ jobId: string; state: string }>({ method: 'POST', path: `/jobs/${encodeURIComponent(jobId)}/commit` }),
    getJob: (jobId: string) => request<UpdaterJob>({ method: 'GET', path: `/jobs/${encodeURIComponent(jobId)}` }),
    listUnackedJobs: () => request<{ jobs: UpdaterJob[] }>({ method: 'GET', path: '/jobs?unacked=1' }).then((r) => r.jobs),
    ackJob: (jobId: string) => request<{ ok: boolean; job: UpdaterJob }>({ method: 'POST', path: `/jobs/${encodeURIComponent(jobId)}/ack` }),
    reconcileUnacked,
    reconcileOnStartup,
    watchJob,
    close() {
      if (startupRetryTimer) { clearTimeout(startupRetryTimer); startupRetryTimer = undefined }
      for (const timer of watchedTimers.values()) clearTimeout(timer)
      watchedTimers.clear()
      readySince.clear()
      waitNotified.clear()
      committingJobs.clear()
    },
  }
}

export type VpsUpdater = ReturnType<typeof createVpsUpdater>
