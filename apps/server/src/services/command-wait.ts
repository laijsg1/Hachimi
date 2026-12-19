import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import type { openDatabase } from '../db/database.ts'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import type { WaitExit, WaitLaunch, WaitProcess } from '../acp/wait-command.ts'
import { activeCommandWaits, hasCommandWaitSchema, resolveCommandWait, waitSource } from '../db/command-waits.ts'
import type { PendingCommandWait } from '../db/command-wait-ops.ts'
import { taskChainId } from '../db/task-chains.ts'
import { findTask } from '../db/primary-tasks.ts'
import { WorkbenchError } from './workbench-error.ts'
import type { WaitInput } from './workbench-tools.ts'

type Job = {
  id: string; chain: string; owner: string; expiresAtMs: number; wakeOn: 'change' | 'exit'
  proc?: WaitProcess; output: string; exit?: WaitExit; decoder: StringDecoder; timer?: ReturnType<typeof setTimeout>
  timedOut?: boolean
}
type Wait = ReturnType<typeof activeCommandWaits>[number]
type WaitEventPayload = {
  reason: string | undefined
  code: number | null | undefined
  jobId: string | undefined
  message: string
  output: string | undefined
}
type Context = { db: ReturnType<typeof openDatabase>; epoch: string; launch?: WaitLaunch; publish(task: TurnV2): void; timeline(message: MessageV2): void; shutdown: AbortSignal }
const limit = 8

function formatWaitLaunchDiagnostic(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined
  const message = error instanceof Error ? error.message : ''
  if (code === 'ENOENT') return '（诊断：执行器 socket 不存在 [ENOENT]，请确认对应 systemd socket 已安装并启动）'
  if (code === 'ECONNREFUSED') return '（诊断：执行器 socket 拒绝连接 [ECONNREFUSED]，请检查对应 systemd 服务状态）'
  if (code === 'EACCES' || code === 'EPERM') return `（诊断：执行器 socket 或目录权限不足 [${code}]）`
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return '（诊断：执行器握手超时）'
  if (message === 'development_root_unavailable') return '（诊断：当前目录不在已授权工作区范围内 [development_root_unavailable]）'
  if (message === 'tool_home_unavailable') return '（诊断：未检测到可用的持久工具主目录 [tool_home_unavailable]）'
  if (message === 'development_home_unavailable') return '（诊断：无法初始化一次性干净环境主目录 [development_home_unavailable]）'
  if (message === 'wait_sandbox_unavailable') return '（诊断：当前环境未配置独立等待沙箱 [wait_sandbox_unavailable]）'
  return ''
}

function takeOutput(job: Job, all: boolean) {
  const end = all || job.exit ? job.output.length : job.output.lastIndexOf('\n') + 1
  const result = job.output.slice(0, end)
  job.output = job.output.slice(end)
  return result
}

export function createCommandWaits({ db, epoch, launch, publish, timeline, shutdown }: Context) {
  const jobs = new Map<string, Job>()
  const pending = new Map<string, PendingCommandWait>()
  const starting = new Set<string>()
  const events = new Map<string, WaitEventPayload>()
  const draining = new Set<Promise<void>>()
  let closing = false
  let authorization = 0

  function dispose(job: Job) {
    clearTimeout(job.timer)
    jobs.delete(job.id)
    if (job.proc && !job.exit) {
      const stop = job.proc.stop().catch(() => { process.stderr.write('等待命令回收失败\n') })
      draining.add(stop)
      void stop.finally(() => draining.delete(stop))
    }
  }

  function valid(task: TurnV2, signal?: AbortSignal) {
    if (closing || shutdown.aborted || signal?.aborted) return false
    const current = findTask(db, task.id)
    return current?.executionStatus === 'running' && current.generation === task.generation && current.runEpoch === epoch
  }

  async function register(task: TurnV2, input: WaitInput, cwd: string, project: boolean,
    redact: (text: string) => string, signal?: AbortSignal) {
    const generation = authorization
    const chain = taskChainId(db, task.id)
    if (!chain || !valid(task, signal) || !hasCommandWaitSchema(db)) throw new WorkbenchError(409, '等待任务已失效')
    if (pending.has(task.id) || starting.has(chain)) throw new WorkbenchError(409, '本轮已经登记等待')
    if (activeCommandWaits(db).length + starting.size + pending.size >= limit || (input.command && jobs.size >= limit)) {
      throw new WorkbenchError(409, '正在等待的任务过多，请稍后再试')
    }
    starting.add(chain)
    let job: Job | undefined
    try {
      const expiresAtMs = Date.now() + (input.timeoutMs ?? 900_000)
      const message = redact(input.message || '等待任务状态变化').slice(0, 300)
      if (input.jobId) {
        const source = waitSource(db, task.id)
        job = jobs.get(input.jobId)
        if (!job || job.owner !== task.id || source?.jobId !== job.id || source.sessionId !== task.sessionId
          || source.chainId !== chain || job.chain !== chain) throw new WorkbenchError(409, '无法续听该命令')
        job.wakeOn = input.wakeOn ?? job.wakeOn
      } else if (input.command) {
        if (!launch) throw new WorkbenchError(409, '当前环境不支持独立沙箱')
        const current: Job = { id: randomUUID(), chain, owner: task.id, expiresAtMs, wakeOn: input.wakeOn ?? 'exit',
          output: '', decoder: new StringDecoder('utf8') }
        job = current
        jobs.set(job.id, job)
        try {
          const proc = await launch({ cwd, project, command: input.command, environment: input.environment === 'development' ? 'clean' : input.environment,
            output(data) { current.output += current.decoder.write(data) } })
          current.proc = proc
          if (!valid(task, signal) || authorization !== generation) throw new Error('wait_cancelled')
          current.timer = setTimeout(() => {
            current.timedOut = true
            void proc.stop().catch(() => undefined)
          }, Math.max(0, expiresAtMs - Date.now())).unref()
          const ended = proc.closed.catch((): WaitExit => ({ reason: 'interrupted', code: null })).then(exit => {
            clearTimeout(current.timer)
            current.output += current.decoder.end()
            current.exit = exit
          })
          if (current.wakeOn === 'exit') await Promise.race([ended, delay(1200, undefined, { ref: false })])
        } catch (error) {
          dispose(current)
          const detail = formatWaitLaunchDiagnostic(error)
          throw new WorkbenchError(409, (input.environment === 'tools'
            ? '持久工具环境不可用，请检查主目录权限及工具执行服务。未切换环境重试。'
            : input.environment && input.environment !== 'worker'
              ? '干净环境不可用，请检查项目权限及开发执行服务。未切换环境重试。'
              : '无法启动独立等待沙箱，请检查执行器') + detail)
        }
      }
      if (!valid(task, signal) || authorization !== generation) {
        if (job) dispose(job)
        throw new WorkbenchError(409, '等待任务已取消')
      }
      if (job?.exit) {
        dispose(job)
        return { waiting: false, ...job.exit, ...(job.timedOut && { reason: 'timeout' }), output: redact(job.output) }
      }
      const wait = { id: randomUUID(), message, expiresAtMs: job?.expiresAtMs ?? expiresAtMs, jobId: job?.id }
      pending.set(task.id, wait)
      return { waiting: true, ...wait, output: job?.wakeOn === 'exit' ? redact(takeOutput(job, true)) : '',
        instruction: !job ? '请告知用户操作步骤，并结束本轮等待用户继续。' : '请展示用户需要的操作步骤，并结束这一轮。已托管命令会自动唤醒原任务，无需再次启动。' }
    } finally { starting.delete(chain) }
  }

  function resolve(wait: Wait, action?: 'cancelled' | 'check') {
    const job = wait.jobId ? jobs.get(wait.jobId) : undefined
    const now = Date.now()
    const reason = action === 'cancelled' ? action
      : wait.jobId && !job ? 'interrupted'
        : job?.timedOut || (!job?.exit && now >= wait.expiresAtMs) ? 'timeout'
          : job?.exit?.reason ?? action ?? (job?.wakeOn === 'change' && job.output.includes('\n') ? 'change' : undefined)
    const result = resolveCommandWait(db, wait, reason, epoch, now)
    if (result === 'pending') return false
    if (result !== 'gone' && 'notice' in result) {
      if (job) dispose(job)
      timeline(result.notice)
    } else if (result !== 'gone') {
      const alive = job && !job.exit && (reason === 'change' || reason === 'check')
      if (alive) job.owner = result.id
      events.set(result.id, { reason, code: job?.exit?.code, jobId: alive ? job.id : undefined,
        message: wait.message, output: job && takeOutput(job, !alive) })
      if (job && !alive) dispose(job)
      publish(result)
    } else if (job && job.owner === wait.turnId) dispose(job)
    return true
  }

  function check() {
    if (closing || shutdown.aborted) return
    for (const wait of activeCommandWaits(db)) resolve(wait)
    for (const turnId of events.keys()) {
      const status = findTask(db, turnId)?.executionStatus
      if (status !== 'queued' && status !== 'running' && status !== 'cancelling') finished(turnId)
    }
    for (const job of jobs.values()) {
      if (!job.exit && Date.now() >= job.expiresAtMs && !job.timedOut) {
        job.timedOut = true
        void job.proc?.stop().catch(() => undefined)
      }
    }
  }
  function finished(turnId: string) {
    pending.delete(turnId)
    events.delete(turnId)
    const active = activeCommandWaits(db)
    for (const job of jobs.values()) {
      if (job.owner === turnId && !active.some(w => w.jobId === job.id)) dispose(job)
    }
  }
  return {
    register, check, finished,
    invalidate() {
      authorization++
      pending.clear()
      for (const wait of activeCommandWaits(db)) resolve(wait, 'cancelled')
      for (const job of jobs.values()) dispose(job)
      events.clear()
    },
    pending: (turnId: string) => pending.get(turnId),
    event(turnId: string, redact: (text: string) => string) {
      const source = waitSource(db, turnId)
      if (!source) return
      const raw = events.get(turnId)
      const payload = raw
        ? {
            reason: raw.reason !== undefined ? redact(raw.reason) : undefined,
            code: raw.code,
            jobId: raw.jobId !== undefined ? redact(raw.jobId) : undefined,
            message: redact(raw.message),
            output: raw.output !== undefined ? redact(raw.output) : undefined,
          }
        : {
            reason: redact(source.jobId ? 'interrupted' : source.event),
            message: redact(source.message),
          }
      return redact(JSON.stringify(payload)).replaceAll('<', '\\u003c')
    },
    list: () => activeCommandWaits(db).map(({ id, sessionId, message, expiresAtMs, jobId }) => ({
      id, sessionId, message, expiresAtMs, kind: jobId ? 'process' as const : 'human' as const,
    })),
    act(id: string, sessionId: string, action: 'check' | 'cancel') {
      const wait = activeCommandWaits(db).find(item => item.id === id && item.sessionId === sessionId)
      if (!wait || !resolve(wait, action === 'check' ? 'check' : 'cancelled')) throw new WorkbenchError(409, '等待任务状态已变化')
    },
    async close() {
      closing = true
      for (const job of jobs.values()) dispose(job)
      await Promise.allSettled([...draining])
    },
  }
}
export type CommandWaits = ReturnType<typeof createCommandWaits>
