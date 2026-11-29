import { parseModelJson } from '../acp/model-json.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { isActiveTurn, replyPreview } from '@hachimi/protocol'
import type { MessageV2, PrimaryMessageRequest, TaskThreadCreate, TurnV2 } from '@hachimi/protocol'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'
import { readTransaction, transaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import { bootstrapPrimary } from '../db/primary-read.ts'
import { findTask, listTasks } from '../db/primary-tasks.ts'
import { listMessagesV2 } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction, existingTaskThreadCreation } from '../db/task-thread-admission.ts'
import { findTaskThread, listTaskThreads, pendingTaskThreadTitles, recentTaskDirectories, renameTaskThread } from '../db/task-threads.ts'
import { maxPromptBytes } from './attachments.ts'
import { contextEnvelope } from './context-envelope.ts'
import type { GatewayEvents } from './gateway-events.ts'
import { WorkbenchError } from './workbench-error.ts'

type Admitted = { turn: TurnV2; message: MessageV2 }
type ProjectDirectory = { cwd: string; branchLabel: string | null }

export type TaskThreadHooks = {
  publish: (sessionId: string) => void
  created: (result: Admitted & { anchor: MessageV2 }) => void
  directory: (cwd: string) => ProjectDirectory
  desktopEnabled: boolean
  workerEnabled: boolean
}

const titleResult = z.strictObject({ title: z.string().trim().min(1).max(160), statusLabel: z.string().max(80).nullable().optional() })

function rejected(result: string): never {
  if (result === 'conflict') throw new WorkbenchError(409, 'localId 已用于不同的消息或子任务')
  if (result === 'invalid_reply_target') throw new WorkbenchError(409, 'invalid_reply_target')
  if (result === 'invalid_attachment') throw new WorkbenchError(409, '附件不可用或已经绑定')
  if (result === 'prompt_too_large') throw new WorkbenchError(413, '执行输入过大')
  throw new WorkbenchError(404, '子任务会话不存在')
}

export function createTaskThreadOrchestrator(ctx: {
  db: ReturnType<typeof openDatabase>; sessionId: string; epoch: string; events: GatewayEvents; shutdown: AbortSignal
  attachmentsEnabled: boolean; workerEnabled: boolean; desktopEnabled: boolean; channel?: ModelTierChannel
  projectDirectory?: TaskThreadHooks['directory']
  timeline: (message: MessageV2) => void
  admitted: (result: Admitted) => void
  stop: (turnId: string, generation: number, instruction: string | undefined, sessionId: string) => TurnV2
}) {
  const { db, sessionId, epoch, events, shutdown } = ctx
  const titleJobs = new Map<string, Promise<void>>()
  const versions = new Map<string, number>()

  function owned(id: string) {
    const thread = findTaskThread(db, id, sessionId)
    if (!thread) throw new WorkbenchError(404, '子任务会话不存在')
    return thread
  }

  function publish(id: string) {
    const thread = findTaskThread(db, id, sessionId)
    if (!thread || (versions.get(id) ?? 0) >= thread.version) return
    versions.delete(id)
    versions.set(id, thread.version)
    if (versions.size > 1024) versions.delete(versions.keys().next().value!)
    events.persistent({ type: 'task_thread.updated', taskThread: thread })
  }

  function created(result: Admitted & { anchor: MessageV2 }) {
    ctx.timeline(result.anchor)
    ctx.admitted(result)
  }

  function directory(cwd: string) {
    if (!ctx.projectDirectory) throw new WorkbenchError(503, 'project_execution_unavailable')
    try { return ctx.projectDirectory(cwd) } catch { throw new WorkbenchError(422, 'invalid_project_directory') }
  }

  function options(request: PrimaryMessageRequest) {
    shutdown.throwIfAborted()
    if (!ctx.workerEnabled) throw new WorkbenchError(503, 'Worker 执行器隔离能力尚未启用')
    const desktop = request.desktop === true || /^\/desktop(?:\s|$)/u.test(request.text ?? '')
    if (desktop && !ctx.desktopEnabled) throw new WorkbenchError(409, '云电脑浏览器操作尚未启用')
    if (request.attachmentIds?.length && !ctx.attachmentsEnabled) throw new WorkbenchError(503, '执行器附件能力尚未启用')
    return { now: Date.now(), runEpoch: epoch, desktop, desktopEnabled: ctx.desktopEnabled, maxPromptBytes }
  }

  function inferTitle(id: string, input: string) {
    const { channel } = ctx
    if (!channel || titleJobs.has(id)) return
    const prompt = 'TASK_THREAD_TITLE\n用用户的语言为任务生成 16 字左右的简短标题。可附一个简短阶段词。仅输出 JSON {"title":"…","statusLabel":null}。下面是待概括的数据。\n'
      + contextEnvelope()(input.trim() || '这条消息仅包含附件，任务目标尚未说明。', 4096)
    const job = (async () => {
      for (const backoff of [0, 350, 1500, 4000]) {
        if (backoff) await delay(backoff, undefined, { signal: shutdown, ref: false })
        const raw = await channel.infer('hydrogen', prompt, shutdown)
        if (shutdown.aborted) return
        if (!raw) continue
        const parsed = titleResult.safeParse(parseModelJson(raw))
        if (!parsed.success) return
        const title = replyPreview(parsed.data.title)
        const label = replyPreview(parsed.data.statusLabel ?? '').slice(0, 80) || null
        if (title && renameTaskThread(db, id, title, label, Date.now())) publish(id)
        return
      }
    })().catch(() => undefined).finally(() => titleJobs.delete(id))
    titleJobs.set(id, job)
  }

  function resumeTitles() {
    if (ctx.channel?.available()) {
      for (const { id, text } of pendingTaskThreadTitles(db, sessionId)) inferTitle(id, text)
    }
  }

  resumeTitles()

  return {
    resumeTitles,
    hooks: { publish, created, directory, desktopEnabled: ctx.desktopEnabled, workerEnabled: ctx.workerEnabled } satisfies TaskThreadHooks,
    list() {
      return readTransaction(db, () => ({ taskThreads: listTaskThreads(db, sessionId), recentDirectories: recentTaskDirectories(db, sessionId) }))
    },
    create(request: TaskThreadCreate) {
      const origin = { key: 'client:' + request.localId }
      const now = Date.now()
      const result = transaction(db, () => {
        const existing = existingTaskThreadCreation(db, sessionId, request, origin, now)
        if (existing.result !== 'new') return existing
        const project = request.cwd && directory(request.cwd)
        return createTaskThreadInTransaction(db, sessionId, request, options(request), {
          ...origin, branchLabel: project ? project.branchLabel : undefined,
        }, project ? project.cwd : undefined)
      })
      if (result.result !== 'created' && result.result !== 'existing') return rejected(result.result)
      if (result.result === 'created') {
        created(result)
        if (!request.title && !request.fromMessageId) inferTitle(result.taskThread.sessionId, request.text ?? '')
      }
      const { taskThread, message, turn } = result
      return { taskThread, message, turn }
    },
    bootstrap(id: string, limit: number, taskLimit: number) {
      return { ...bootstrapPrimary(db, owned(id).sessionId, epoch, limit, taskLimit, Date.now()), taskThread: owned(id) }
    },
    messages(id: string, page: MessagePage) { return listMessagesV2(db, owned(id).sessionId, page) },
    tasks(id: string, limit: number, offset: number) {
      return readTransaction(db, () => listTasks(db, owned(id).sessionId, limit, offset))
    },
    post(id: string, request: PrimaryMessageRequest) {
      const result = admitTaskThreadMessage(db, owned(id).sessionId, request, options(request))
      if (result.result !== 'created' && result.result !== 'existing') return rejected(result.result)
      if (result.result === 'created') ctx.admitted(result)
      return { message: result.message, turn: result.turn }
    },
    stop(id: string, target: string, generation: number, instruction?: string) {
      owned(id)
      const task = findTask(db, target)
      if (!task || task.sessionId !== id || !isActiveTurn(task.executionStatus)) throw new WorkbenchError(409, '任务已结束或代次已变更')
      return ctx.stop(target, generation, instruction, id)
    },
    async close() { await Promise.allSettled(titleJobs.values()) },
  }
}
