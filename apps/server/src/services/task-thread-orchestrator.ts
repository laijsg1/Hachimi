import { isAbsolute, join } from 'node:path'
import { activeTurnStreams } from './turn-stream.ts'
import { parseModelJson } from '../acp/model-json.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { isActiveTurn, replyPreview } from '@hachimi/protocol'
import type {
  MessageV2, PrimaryMessageRequest, SessionConfigPatch, TaskSource, TaskThreadCompactRequest,
  TaskThreadCreate, TaskThreadMessageRequest, TaskThreadStartRequest, TurnV2,
} from '@hachimi/protocol'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'
import { readTransaction, transaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import { bootstrapPrimaryInTransaction } from '../db/primary-read.ts'
import {
  defaultTaskThreadItemsLimit, listTaskThreadItems, readTaskThreadItemsInTransaction,
} from '../db/task-thread-items.ts'
import { taskThreadItemsSchemaAvailable } from '../db/migration-task-thread-items.ts'
import type { TaskThreadItemPage } from '../db/task-thread-items.ts'
import { findTask, listTaskPanel, listTasks } from '../db/primary-tasks.ts'
import { listMessagesV2 } from '../db/sessions.ts'
import type { MessagePage } from '../db/sessions.ts'
import {
  admitTaskThreadCompact, admitTaskThreadMessage, createTaskThreadInTransaction,
  existingTaskThreadCreation, existingTaskThreadFromSource, startTaskThreadInTransaction, taskThreadSource,
} from '../db/task-thread-admission.ts'
import {
  dismissTaskThreadInTransaction, findTaskThread, listTaskThreads, patchTaskThreadConfig,
  pendingTaskThreadTitles, recentTaskDirectories, renameTaskThread,
} from '../db/task-threads.ts'
import { maxPromptBytes } from './attachments.ts'
import { contextEnvelope } from './context-envelope.ts'
import type { GatewayEvents } from './gateway-events.ts'
import { WorkbenchError } from './workbench-error.ts'

type Admitted = {
  turn: TurnV2
  message: MessageV2
  cancellation?: NonNullable<ReturnType<typeof import('../db/task-cancellation.ts').cancelTaskInTransaction>>
  waitsSuperseded?: boolean
}
type ProjectDirectory = { cwd: string; branchLabel: string | null }

export type TaskThreadHooks = {
  publish: (sessionId: string) => void
  created: (result: { anchor: MessageV2; turn?: TurnV2 | null; message?: MessageV2 | null }) => void
  admitted?: (result: Admitted) => void
  directory: (cwd: string) => ProjectDirectory
  desktopEnabled: boolean
  workerEnabled: boolean
}

const titleResult = z.strictObject({ title: z.string().trim().min(1).max(160), statusLabel: z.string().max(80).nullable().optional() })

function rejected(result: string): never {
  if (result === 'conflict') throw new WorkbenchError(409, 'localId 已用于不同的消息或子任务')
  if (result === 'invalid_reply_target') throw new WorkbenchError(409, 'invalid_reply_target')
  if (result === 'invalid_quoted_item') throw new WorkbenchError(409, 'invalid_quoted_item')
  if (result === 'invalid_attachment') throw new WorkbenchError(409, '附件不可用或已经绑定')
  if (result === 'prompt_too_large') throw new WorkbenchError(413, '执行输入过大')
  if (result === 'invalid_model') throw new WorkbenchError(409, '执行器尚未提供指定模型')
  if (result === 'invalid_thought') throw new WorkbenchError(409, '执行器尚未提供指定思考档位')
  if (result === 'invalid_config') throw new WorkbenchError(400, '模型路由配置无效')
  if (result === 'cancelled') throw new WorkbenchError(409, '子任务卡片已取消')
  if (result === 'started') throw new WorkbenchError(409, '子任务已启动，无法取消卡片')
  if (result === 'not_started') throw new WorkbenchError(409, '子任务尚未启动或已取消')
  if (result === 'busy') throw new WorkbenchError(409, '子任务正在执行中，请等待当前任务结束后再试')
  throw new WorkbenchError(404, '子任务会话不存在')
}

export function createTaskThreadOrchestrator(ctx: {
  nudgeMemory?: (session: string) => void
  db: ReturnType<typeof openDatabase>; sessionId: string; epoch: string; events: GatewayEvents; shutdown: AbortSignal
  attachmentsEnabled: boolean; workerEnabled: boolean; desktopEnabled: boolean; channel?: ModelTierChannel
  projectDirectory?: TaskThreadHooks['directory']
  projectRoots?: readonly string[]
  timeline: (message: MessageV2) => void
  admitted: (result: Admitted) => void
  stop: (turnId: string, generation: number, instruction: string | undefined, sessionId: string) => TurnV2
  now?: () => number
}) {
  const { db, sessionId, epoch, events, shutdown } = ctx
  const nowFn = ctx.now ?? Date.now
  const sourceSuggestions = new Map<string, ReturnType<typeof suggestTitle>>()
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

  function created(result: { anchor: MessageV2; turn?: TurnV2 | null; message?: MessageV2 | null }) {
    ctx.timeline(result.anchor)
    if (result.turn && result.message) ctx.admitted({ turn: result.turn, message: result.message })
    else if (result.anchor.taskThread) publish(result.anchor.taskThread.sessionId)
  }

  function directory(cwd: string) {
    if (!ctx.projectDirectory) throw new WorkbenchError(503, 'project_execution_unavailable')
    if (!isAbsolute(cwd) && !cwd.startsWith('~') && ctx.projectRoots?.length) {
      const trimmed = cwd.replace(/\/+$/u, '')
      const segments = trimmed.split('/')
      if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\')
        || segments.some((segment) => !segment || segment === '.' || segment === '..')) {
        throw new WorkbenchError(422, 'invalid_project_directory')
      }
      const matches = new Map<string, ProjectDirectory>()
      for (const root of ctx.projectRoots) {
        if (root === '/') continue
        try {
          const resolved = ctx.projectDirectory(join(root, trimmed))
          matches.set(resolved.cwd, resolved)
        } catch {
          // Candidate not present or disallowed under this root.
        }
      }
      if (matches.size === 1) return matches.values().next().value!
      throw new WorkbenchError(422, 'invalid_project_directory')
    }
    try { return ctx.projectDirectory(cwd) } catch { throw new WorkbenchError(422, 'invalid_project_directory') }
  }

  function options(request: PrimaryMessageRequest | TaskThreadMessageRequest) {
    shutdown.throwIfAborted()
    if (!ctx.workerEnabled) throw new WorkbenchError(503, 'Worker 执行器隔离能力尚未启用')
    const desktop = request.desktop === true || /^\/desktop(?:\s|$)/u.test(request.text ?? '')
    if (desktop && !ctx.desktopEnabled) throw new WorkbenchError(409, '云电脑浏览器操作尚未启用')
    if (request.attachmentIds?.length && !ctx.attachmentsEnabled) throw new WorkbenchError(503, '执行器附件能力尚未启用')
    return { now: nowFn(), runEpoch: epoch, desktop, desktopEnabled: ctx.desktopEnabled, maxPromptBytes }
  }

  async function suggestTitle(input: string, productSessionId?: string) {
    const { channel } = ctx
    if (!channel) return
    const prompt = 'TASK_THREAD_TITLE\n用用户的语言为任务生成 16 字左右的简短标题。可附一个简短阶段词。仅输出 JSON {"title":"…","statusLabel":null}。下面是待概括的数据。\n'
      + contextEnvelope()(input.trim() || '这条消息仅包含附件，任务目标尚未说明。', 4096)
    for (const backoff of [0, 350, 1500, 4000]) {
      if (backoff) await delay(backoff, undefined, { signal: shutdown, ref: false })
      const raw = await channel.infer('hydrogen', prompt, shutdown, { role: 'micro', origin: 'thread_title', productSessionId })
      if (shutdown.aborted) return
      if (!raw) continue
      const parsed = titleResult.safeParse(parseModelJson(raw))
      if (!parsed.success) return
      const title = replyPreview(parsed.data.title)
      const label = replyPreview(parsed.data.statusLabel ?? '').slice(0, 80) || null
      if (title) return { title, label }
      return
    }
  }

  function suggestSourceTitle(source: TaskSource) {
    const input = source.selected.map(({ role, text }) => role + '：' + text).join('\n')
    const running = sourceSuggestions.get(input)
    if (running) return running
    const job = suggestTitle(input).catch(() => undefined).finally(() => sourceSuggestions.delete(input))
    sourceSuggestions.set(input, job)
    return job
  }

  function inferTitle(id: string, input: string, source?: TaskSource) {
    if (!ctx.channel || titleJobs.has(id)) return
    const job = (source ? suggestSourceTitle(source) : suggestTitle(input, id)).then((result) => {
      if (result && renameTaskThread(db, id, result.title, result.label, nowFn())) publish(id)
    }).catch(() => undefined).finally(() => titleJobs.delete(id))
    titleJobs.set(id, job)
  }

  function source(id: string, byMessage: boolean) {
    const result = readTransaction(db, () => taskThreadSource(db, sessionId, id, byMessage))
    if (!result) throw new WorkbenchError(404, '来源消息不存在')
    return result
  }

  function resumeTitles() {
    if (ctx.channel?.available()) {
      for (const { id, text } of pendingTaskThreadTitles(db, sessionId)) inferTitle(id, text)
    }
  }

  resumeTitles()

  return {
    resumeTitles,
    hooks: { publish, created, admitted: ctx.admitted, directory, desktopEnabled: ctx.desktopEnabled, workerEnabled: ctx.workerEnabled } satisfies TaskThreadHooks,
    list() {
      return readTransaction(db, () => ({ taskThreads: listTaskThreads(db, sessionId), recentDirectories: recentTaskDirectories(db, sessionId) }))
    },
    source,
    async sourceTitle(id: string) {
      const origin = source(id, true)
      if (origin.sessionId) return { title: owned(origin.sessionId).title }
      return { title: (await suggestSourceTitle(origin))?.title ?? null }
    },
    create(request: TaskThreadCreate) {
      const origin = { key: 'client:' + request.localId }
      const now = nowFn()
      const result = transaction(db, () => {
        const existing = existingTaskThreadCreation(db, sessionId, request, origin, now)
        if (existing.result !== 'new') return existing
        const fork = request.fromMessageId && existingTaskThreadFromSource(db, sessionId, request.fromMessageId, now)
        if (fork) {
          if (request.text?.trim() || request.attachmentIds?.length) throw new WorkbenchError(409, '来源消息已有子会话')
          return fork
        }
        const project = request.cwd && directory(request.cwd)
        return createTaskThreadInTransaction(db, sessionId, request, options(request), {
          ...origin, branchLabel: project ? project.branchLabel : undefined,
        }, project ? project.cwd : undefined)
      })
      if (result.result !== 'created' && result.result !== 'existing') return rejected(result.result)
      if (result.result === 'created') {
        created(result)
        if (!request.title) {
          const inherited = request.fromMessageId ? source(result.taskThread.sessionId, false) : undefined
          inferTitle(result.taskThread.sessionId, request.text ?? '', inherited)
        }
      }
      const { taskThread, message, turn } = result
      return { taskThread, message, turn }
    },
    activeTurnStreams(id: string) { return activeTurnStreams(db, owned(id).sessionId) },
    itemsSupported() { return taskThreadItemsSchemaAvailable(db) },
    bootstrap(id: string, limit: number, taskLimit: number, includeItems = false) {
      return readTransaction(db, () => {
        const now = nowFn()
        const taskThread = owned(id)
        const base = bootstrapPrimaryInTransaction(db, taskThread.sessionId, epoch, limit, taskLimit, now)
        return {
          ...base,
          taskThread,
          ...(includeItems && taskThreadItemsSchemaAvailable(db) && {
            threadItems: readTaskThreadItemsInTransaction(db, taskThread.sessionId, { limit: defaultTaskThreadItemsLimit }),
          }),
        }
      })
    },
    items(id: string, page: TaskThreadItemPage) {
      return listTaskThreadItems(db, owned(id).sessionId, page)
    },
    messages(id: string, page: MessagePage) { return listMessagesV2(db, owned(id).sessionId, page) },
    tasks(id: string, limit: number, offset: number, panel = false) {
      return readTransaction(db, () => {
        const { sessionId } = owned(id)
        return panel ? listTaskPanel(db, sessionId, limit, offset) : listTasks(db, sessionId, limit, offset)
      })
    },
    post(id: string, request: TaskThreadMessageRequest) {
      const result = admitTaskThreadMessage(db, owned(id).sessionId, request, options(request))
      if (result.result !== 'created' && result.result !== 'existing') return rejected(result.result)
      if (result.result === 'created') {
        ctx.admitted(result)
        if (result.resolvedCheckins) events.persistent({ type: 'task_thread.checkin_resolved', ...result.resolvedCheckins })
        if ('staleCards' in result && result.staleCards?.length) {
          for (const update of result.staleCards) events.persistent({ type: 'message.cards_updated', ...update })
        }
      }
      return { message: result.message, turn: result.turn }
    },
    patchConfig(id: string, patch: SessionConfigPatch) {
      const target = owned(id)
      const result = patchTaskThreadConfig(db, target.sessionId, sessionId, patch, nowFn())
      if (result.result !== 'updated' && result.result !== 'unchanged') return rejected(result.result)
      if (result.result === 'updated') publish(target.sessionId)
      return { taskThread: result.taskThread }
    },
    start(id: string, request: TaskThreadStartRequest) {
      shutdown.throwIfAborted()
      if (!ctx.workerEnabled) throw new WorkbenchError(503, 'Worker 执行器隔离能力尚未启用')
      const target = owned(id)
      const result = startTaskThreadInTransaction(db, sessionId, target.sessionId, request, {
        now: nowFn(), runEpoch: epoch, desktopEnabled: ctx.desktopEnabled, maxPromptBytes, directory,
      })
      if (result.result !== 'started' && result.result !== 'existing') return rejected(result.result)
      if (result.result === 'started') {
        ctx.admitted({ turn: result.turn, message: result.message })
        const raw = readTransaction(db, () => db.prepare('SELECT needs_title, initial_brief, source_message_id FROM task_threads WHERE session_id = ?').get(target.sessionId))
        if (raw?.needs_title === 1) {
          const inherited = typeof raw.source_message_id === 'string' ? source(target.sessionId, false) : undefined
          inferTitle(target.sessionId, typeof raw.initial_brief === 'string' ? raw.initial_brief : '', inherited)
        }
      }
      return { taskThread: result.taskThread, message: result.message, turn: result.turn }
    },
    dismiss(id: string) {
      const target = owned(id)
      const result = dismissTaskThreadInTransaction(db, sessionId, target.sessionId, nowFn())
      if (result.result !== 'dismissed' && result.result !== 'existing') return rejected(result.result)
      if (result.result === 'dismissed') publish(target.sessionId)
      return { taskThread: result.taskThread }
    },
    compact(id: string, request: TaskThreadCompactRequest) {
      shutdown.throwIfAborted()
      if (!ctx.workerEnabled) throw new WorkbenchError(503, 'Worker 执行器隔离能力尚未启用')
      const target = owned(id)
      const result = admitTaskThreadCompact(db, sessionId, target.sessionId, request, { now: nowFn(), runEpoch: epoch })
      if (result.result !== 'created' && result.result !== 'existing') return rejected(result.result)
      if (result.result === 'created') {
        ctx.nudgeMemory?.(target.sessionId)
        ctx.admitted({ turn: result.turn, message: result.message, waitsSuperseded: result.waitsSuperseded })
      }
      return { message: result.message, turn: result.turn }
    },
    stop(id: string, target: string, generation: number, instruction?: string) {
      owned(id)
      const task = findTask(db, target)
      if (!task || task.sessionId !== id || !isActiveTurn(task.executionStatus)) throw new WorkbenchError(409, '任务已结束或代次已变更')
      return ctx.stop(target, generation, instruction, id)
    },
    async close() { await Promise.allSettled([...titleJobs.values(), ...sourceSuggestions.values()]) },
  }
}
