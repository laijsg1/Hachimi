import { z } from 'zod'
import { withoutMarkdownImages } from './assistant-markdown.ts'
import { idSchema, permissionRequestSchema, sessionSchema, timestampMsSchema, turnSchema } from './entities.ts'
import type { Message, Turn } from './entities.ts'
import { dotStateSchema } from './ws.ts'
import type { WsFrame } from './ws.ts'
import { isActiveTurn, legacyMemoryStateSchema, memoryStateSchema, messageV2Schema, operationReceiptSchema, sessionConfigSchema, turnV2Schema } from './v2.ts'
import type { MessageV2, TurnV2 } from './v2.ts'

import { taskThreadUpdatedFrameSchema } from './task-threads.ts'
import type { TaskThread } from './task-threads.ts'

const persistent = { version: z.literal(2), kind: z.literal('persistent') }
const ephemeral = { version: z.literal(2), kind: z.literal('ephemeral') }
export const replyPreviewLimit = 8192

export const wsPersistentFrameV2Schema = z.discriminatedUnion('type', [
  z.strictObject({ ...persistent, type: z.literal('session.updated'), session: sessionSchema }),
  z.strictObject({ ...persistent, type: z.literal('turn.updated'), turn: turnSchema }),
  z.strictObject({ ...persistent, type: z.literal('message.created'), message: messageV2Schema }),
  z.strictObject({ ...persistent, type: z.literal('permission.updated'), permission: permissionRequestSchema }),
  z.strictObject({ ...persistent, type: z.literal('scheduled_reminder'), runId: idSchema, message: messageV2Schema }),
  z.strictObject({ ...persistent, type: z.literal('task.updated'), task: turnV2Schema }),
  z.strictObject({ ...persistent, type: z.literal('memory.updated'), memory: z.union([memoryStateSchema, legacyMemoryStateSchema]) }),
  z.strictObject({ ...persistent, type: z.literal('config.updated'), config: sessionConfigSchema }),
  z.strictObject({ ...persistent, type: z.literal('receipt.updated'), sessionId: idSchema.optional(), receipt: operationReceiptSchema }),
  z.strictObject({ ...persistent, type: z.literal('reminder.updated') }),
  z.strictObject({ ...persistent, type: z.literal('routine.updated'), routineId: idSchema }),
  z.strictObject({ ...persistent, type: z.literal('heartbeat.updated') }),
  z.strictObject({ ...persistent, type: z.literal('apps.updated') }),
  z.strictObject({ ...persistent, type: z.literal('ambient.updated') }),
  taskThreadUpdatedFrameSchema,
])
export const wsEphemeralFrameV2Schema = z.discriminatedUnion('type', [
  z.strictObject({ ...ephemeral, type: z.literal('desktop.updated'), revision: z.number().int().min(0) }),
  z.strictObject({ ...ephemeral, type: z.literal('dot.state'), sessionId: idSchema, state: dotStateSchema }),
  z.strictObject({ ...ephemeral, type: z.literal('reply.preview'), sessionId: idSchema, turnId: idSchema,
    generation: z.int().positive(), text: z.string().max(replyPreviewLimit) }),
  z.strictObject({ ...ephemeral, type: z.literal('ping'), sentAtMs: timestampMsSchema }),
  z.strictObject({ ...ephemeral, type: z.literal('pong'), sentAtMs: timestampMsSchema }),
  z.strictObject({ ...ephemeral, type: z.literal('app.state'), state: z.enum(['active', 'inactive', 'background']) }),
])
export const wsFrameV2Schema = z.union([wsPersistentFrameV2Schema, wsEphemeralFrameV2Schema])
export const v2WsFrameSchema = wsFrameV2Schema

export type WsFrameV2 = z.infer<typeof wsFrameV2Schema>
export type WsPersistentFrameV2 = z.infer<typeof wsPersistentFrameV2Schema>

export function projectTaskThreadV1<T extends { status: TaskThread['status']; launchState?: unknown; config?: unknown }>(thread: T): Omit<T, 'launchState' | 'config'> {
  const { launchState: _launchState, config: _config, ...rest } = thread
  return {
    ...rest,
    status: thread.status === 'pending_start' ? 'idle' : thread.status,
  }
}

export function projectTaskThreadMessageV1(message: MessageV2): MessageV2 {
  if (message.kind !== 'task_thread_anchor' || !message.taskThread) return message
  return {
    ...message,
    taskThread: projectTaskThreadV1(message.taskThread) as MessageV2['taskThread'],
  }
}

export function projectTaskThreadMessage(message: MessageV2): MessageV2 {
  if (message.kind !== 'task_thread_anchor') return message
  const { kind: _kind, taskThread, replyTo: _replyTo, ...base } = message
  const title = taskThread?.title ?? base.text
  const preview = taskThread?.latestPreview
  return { ...base, role: 'system', text: '子任务：' + title + (preview ? ' · ' + preview : '') }
}

export function projectMessageV1(input: MessageV2): Message {
  const { kind, replyTo: _replyTo, taskThread: _taskThread, ...message } = projectTaskThreadMessage(input)
  if (message.role === 'assistant') message.text = withoutMarkdownImages(message.text)
  if (kind === 'scheduled_reminder') return { ...message, kind }
  if (kind !== 'worker_result') return message
  let text = message.text
  const attachments = message.attachments.map((attachment) => {
    if (attachment.url !== '/api/attachments/' + attachment.id) return attachment
    const name = 'sealed-' + attachment.id
    text = text.replaceAll('](' + attachment.url + ')', '](reports/' + name + ')')
    return { ...attachment, name, url: '/api/workspace/files/' + name }
  })
  return { ...message, text, attachments }
}

export function projectTurnV1(turn: TurnV2): Turn {
  const { id, sessionId, userMessageId, runEpoch, startedAtMs, endedAtMs, reason } = turn
  const status = turn.executionStatus
  const executionStatus = isActiveTurn(status) ? 'running'
    : status === 'interrupted_unknown' ? 'interrupted' : status
  return turnSchema.parse({ id, sessionId, userMessageId, runEpoch, startedAtMs, endedAtMs, reason, executionStatus })
}

export function projectFrameV1(frame: WsFrameV2): WsFrame | undefined {
  switch (frame.type) {
    case 'message.created':
    case 'scheduled_reminder':
      return { ...frame, version: 1, message: projectMessageV1(frame.message) }
    case 'task.updated':
    case 'memory.updated':
    case 'config.updated':
    case 'receipt.updated':
    case 'reminder.updated':
    case 'routine.updated':
    case 'heartbeat.updated':
    case 'apps.updated':
    case 'ambient.updated':
    case 'task_thread.updated':
    case 'desktop.updated':
    case 'reply.preview':
      return
    default:
      return { ...frame, version: 1 }
  }
}
