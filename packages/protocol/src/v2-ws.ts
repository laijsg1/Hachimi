import { z } from 'zod'
import { withoutMarkdownImages } from './assistant-markdown.ts'
import { idSchema, permissionRequestSchema, sessionSchema, timestampMsSchema, turnSchema } from './entities.ts'
import type { Attachment, Message, Turn } from './entities.ts'
import { messageCardsUpdatedFrameSchema } from './rich-reply.ts'
import { dotStateSchema } from './ws.ts'
import type { WsFrame } from './ws.ts'
import {
  isActiveTurn, legacyMemoryStateSchema, memoryStateSchema, messageV2Schema, operationReceiptSchema, sessionConfigSchema,
  turnStepSchema, turnV2Schema,
} from './v2.ts'
import type { MessageV2, TurnV2 } from './v2.ts'

import {
  taskThreadCheckinResolvedFrameSchema, taskThreadItemCreatedFrameSchema, taskThreadUpdatedFrameSchema,
} from './task-threads.ts'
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
  taskThreadCheckinResolvedFrameSchema,
  taskThreadItemCreatedFrameSchema,
  messageCardsUpdatedFrameSchema,
])
export const wsEphemeralFrameV2Schema = z.discriminatedUnion('type', [
  z.strictObject({ ...ephemeral, type: z.literal('desktop.updated'), revision: z.number().int().min(0) }),
  z.strictObject({ ...ephemeral, type: z.literal('dot.state'), sessionId: idSchema, state: dotStateSchema }),
  z.strictObject({ ...ephemeral, type: z.literal('reply.preview'), sessionId: idSchema, turnId: idSchema,
    generation: z.int().positive(), text: z.string().max(replyPreviewLimit) }),
  z.strictObject({
    ...ephemeral,
    type: z.literal('turn.step'),
    sessionId: idSchema,
    turnId: idSchema,
    step: turnStepSchema,
  }),
  z.strictObject({
    ...ephemeral,
    type: z.literal('turn.stream'),
    sessionId: idSchema,
    turnId: idSchema,
    seq: z.int().nonnegative(),
    offset: z.int().nonnegative(),
    text: z.string(),
  }),
  z.strictObject({ ...ephemeral, type: z.literal('ping'), sentAtMs: timestampMsSchema }),
  z.strictObject({ ...ephemeral, type: z.literal('pong'), sentAtMs: timestampMsSchema }),
  z.strictObject({ ...ephemeral, type: z.literal('app.state'), state: z.enum(['active', 'inactive', 'background']), activeSessionId: idSchema.nullable().optional() }),
])
export const wsFrameV2Schema = z.union([wsPersistentFrameV2Schema, wsEphemeralFrameV2Schema])
export const wsEventSchema = wsFrameV2Schema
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

function stripAttachmentDimensions(attachments: MessageV2['attachments']): Attachment[] {
  return attachments.map(({ id, name, mediaType, url }) => ({ id, name, mediaType, url }))
}

function hasAttachmentDimensions(attachments: MessageV2['attachments']) {
  return attachments.some((attachment) => 'width' in attachment || 'height' in attachment)
}

export function projectMessageV2V7(message: MessageV2): MessageV2 {
  if (message.quotedItem === undefined) return message
  const { quotedItem: _quotedItem, ...rest } = message
  return rest
}

export function projectMessageV2V6(message: MessageV2): MessageV2 {
  const base = projectMessageV2V7(message)
  const hasRichAttachments = hasAttachmentDimensions(base.attachments)
  if (base.cards === undefined && base.cardStates === undefined && !hasRichAttachments) return base
  const { cards: _cards, cardStates: _cardStates, ...rest } = base
  return hasRichAttachments ? { ...rest, attachments: stripAttachmentDimensions(rest.attachments) } : rest
}

export function projectMessageV2V5(message: MessageV2): MessageV2 {
  const base = projectMessageV2V6(message)
  if (base.ambientAlert === undefined) return base
  const { ambientAlert: _ambientAlert, ...rest } = base
  return rest
}

export function projectMessageV2V4(message: MessageV2): MessageV2 {
  const base = projectMessageV2V5(message)
  if (base.threadCheckin && base.role === 'assistant') {
    const { threadCheckin: _threadCheckin, ...rest } = base
    return rest
  }
  return base
}

export function projectMessageV2V3(message: MessageV2): MessageV2 {
  const base = projectMessageV2V6(message)
  const { ambientAlert: _ambientAlert, threadCheckin: _threadCheckin, autoReply: _autoReply, ...rest } = base
  return rest
}

export function projectMessageV2Legacy(message: MessageV2): MessageV2 {
  const { id, sessionId, turnId, seq, localId, role, text, attachments, createdAtMs, kind, replyTo, taskThread } = projectMessageV2V6(message)
  return { id, sessionId, turnId, seq, localId, role, text, attachments, createdAtMs,
    ...(kind && { kind }), ...(replyTo && { replyTo }), ...(taskThread && { taskThread }) }
}

export function projectTaskThreadMessageV1(message: MessageV2): MessageV2 {
  const base = projectMessageV2Legacy(message)
  if (base.kind !== 'task_thread_anchor' || !base.taskThread) return base
  return {
    ...base,
    taskThread: projectTaskThreadV1(base.taskThread) as MessageV2['taskThread'],
  }
}

export function projectTaskThreadMessage(message: MessageV2): MessageV2 {
  const clean = projectMessageV2Legacy(message)
  if (clean.kind !== 'task_thread_anchor') return clean
  const { kind: _kind, taskThread, replyTo: _replyTo, ...base } = clean
  const title = taskThread?.title ?? base.text
  const preview = taskThread?.latestPreview
  return { ...base, role: 'system', text: '子任务：' + title + (preview ? ' · ' + preview : '') }
}

export function projectMessageV1(input: MessageV2): Message {
  const { kind, replyTo: _replyTo, taskThread: _taskThread, steps: _steps, cards: _cards, cardStates: _cardStates, ...message } = projectTaskThreadMessage(input)
  const baseAttachments = stripAttachmentDimensions(message.attachments)
  const text = message.role === 'assistant' ? withoutMarkdownImages(message.text) : message.text
  if (kind === 'scheduled_reminder') return { ...message, text, attachments: baseAttachments, kind }
  if (kind !== 'worker_result') return { ...message, text, attachments: baseAttachments }
  let rewritten = text
  const attachments = baseAttachments.map((attachment) => {
    if (attachment.url !== '/api/attachments/' + attachment.id) return attachment
    const name = 'sealed-' + attachment.id
    rewritten = rewritten.replaceAll('](' + attachment.url + ')', '](reports/' + name + ')')
    return { ...attachment, name, url: '/api/workspace/files/' + name }
  })
  return { ...message, text: rewritten, attachments }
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
    case 'task_thread.checkin_resolved':
    case 'task_thread.item_created':
    case 'message.cards_updated':
    case 'desktop.updated':
    case 'reply.preview':
    case 'turn.step':
    case 'turn.stream':
      return
    case 'app.state':
      return { version: 1, kind: frame.kind, type: frame.type, state: frame.state }
    default:
      return { ...frame, version: 1 }
  }
}
