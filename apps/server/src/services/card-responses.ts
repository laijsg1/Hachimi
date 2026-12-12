import {
  cardRespondRequestSchema,
  cardRespondResponseSchema,
} from '@hachimi/protocol'
import type {
  CardRespondRequest,
  CardRespondResponse,
  CardResponsePayload,
  MessageCard,
  MessageCardState,
} from '@hachimi/protocol'
import { transaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import {
  findMessageCard,
  markThreadCardsStale,
  readCardStates,
  updateCardStateCas,
} from '../db/message-cards.ts'
import { admitPrimaryMessageInTransaction } from '../db/primary-admission.ts'
import { findTask } from '../db/primary-tasks.ts'
import { timelineMessageFrom } from '../db/rows.ts'
import { isThreadFreshForSupervisor } from '../db/subsession-supervisor.ts'
import { admitTaskThreadMessageInTransaction } from '../db/task-thread-admission.ts'
import { findTaskThread } from '../db/task-threads.ts'
import { maxPromptBytes } from './attachments.ts'
import type { GatewayEvents } from './gateway-events.ts'

export type CardRespondOutcome =
  | { ok: true; status: 200; body: CardRespondResponse }
  | { ok: false; status: 400 | 404 | 503; code: string; message: string }
  | { ok: false; status: 409; code: 'card_conflict' | 'thread_stale'; cardState: MessageCardState }

type PrimaryAdmitted = Extract<ReturnType<typeof admitPrimaryMessageInTransaction>, { result: 'created' }>
type ThreadAdmitted = Extract<ReturnType<typeof admitTaskThreadMessageInTransaction>, { result: 'created' }>
type CardBroadcast = { sessionId: string; messageId: string; cardStates: MessageCardState[] }

export type CardResponseDeps = {
  db: ReturnType<typeof openDatabase>
  epoch: string
  events: GatewayEvents
  routerEnabled: () => boolean
  workerEnabled: boolean
  desktopEnabled: boolean
  canDispatch: boolean
  now?: () => number
  recordCatchup?: (note: string) => void
  onPrimaryAdmitted: (admitted: PrimaryAdmitted) => void
  onThreadAdmitted: (admitted: ThreadAdmitted) => void
}

function clampSummary(text: string, max = 500) {
  return text.trim().slice(0, max).replace(/[\uD800-\uDBFF]$/u, '').trim()
}

function buildValidatedSubmission(
  card: MessageCard,
  request: CardRespondRequest,
): { ok: true; userText: string; response: CardResponsePayload } | { ok: false; message: string } {
  const { optionIds, actionId, otherText } = request
  if (actionId !== undefined) {
    const action = card.actions?.find((item) => item.id === actionId && item.kind === 'reply')
    if (!action || action.kind !== 'reply') return { ok: false, message: '卡片动作无效或不支持提交' }
    const summary = clampSummary(action.label)
    return {
      ok: true,
      userText: action.text,
      response: { actionId, summary },
    }
  }

  const choice = card.choice
  if (!choice) return { ok: false, message: '该卡片不包含可提交的选项' }

  const hasOptions = Boolean(optionIds && optionIds.length > 0)
  const hasOther = otherText !== undefined
  if (hasOther && !choice.allowOther) return { ok: false, message: '该卡片不支持补充文本回复' }
  if (choice.mode === 'single') {
    if (hasOptions && hasOther) return { ok: false, message: '单选卡片不能同时提交选项与补充文本' }
    if (hasOptions && optionIds!.length !== 1) return { ok: false, message: '单选卡片只能选择一个选项' }
    if (!hasOptions && !hasOther) return { ok: false, message: '请选择一个选项' }
  } else if (!hasOptions && !hasOther) {
    return { ok: false, message: '请至少选择一个选项或填写回复' }
  }

  const optionMap = new Map(choice.options.map((option) => [option.id, option]))
  const selectedOptions = (optionIds ?? []).map((id) => optionMap.get(id))
  if (selectedOptions.some((item) => !item)) {
    return { ok: false, message: '包含无效的卡片选项 ID' }
  }

  const labels = selectedOptions.map((item) => item!.label).join('、')
  const combinedSummary = labels && hasOther
    ? `${labels}（${otherText}）`
    : labels || otherText!
  const summary = clampSummary(combinedSummary)

  let userText: string
  if (card.title) {
    if (labels && hasOther) userText = `针对「${card.title}」选择：${labels}\n补充说明：${otherText}`
    else if (labels) userText = `针对「${card.title}」选择：${labels}`
    else userText = `针对「${card.title}」回复：${otherText}`
  } else if (labels && hasOther) {
    userText = `已选择：${labels}\n补充说明：${otherText}`
  } else if (labels) {
    userText = `已选择：${labels}`
  } else {
    userText = otherText!
  }

  return {
    ok: true,
    userText,
    response: {
      ...(hasOptions && { optionIds }),
      ...(hasOther && { otherText }),
      summary,
    },
  }
}

function mergeBroadcasts(primary: CardBroadcast, others: readonly CardBroadcast[] = []): CardBroadcast[] {
  const byMessage = new Map<string, CardBroadcast>()
  for (const item of others) {
    if (item.cardStates.length > 0) byMessage.set(item.messageId, item)
  }
  if (primary.cardStates.length > 0) byMessage.set(primary.messageId, primary)
  return [...byMessage.values()]
}

export function respondToCard(deps: CardResponseDeps, rawRequest: unknown): CardRespondOutcome {
  const parsed = cardRespondRequestSchema.safeParse(rawRequest)
  if (!parsed.success) {
    return { ok: false, status: 400, code: 'invalid_card_request', message: '卡片响应参数无效' }
  }
  const request = parsed.data
  const { messageId, cardId, clientRequestId, expectedRevision } = request
  const { db, events } = deps
  const now = (deps.now ?? Date.now)()

  const txResult = transaction(db, () => {
    const row = findMessageCard(db, messageId, cardId)
    if (!row) {
      return { kind: 'error' as const, status: 404 as const, code: 'card_not_found', message: '卡片不存在' }
    }
    if (!row.state) {
      return { kind: 'error' as const, status: 400 as const, code: 'card_not_interactive', message: '该卡片不支持交互提交' }
    }

    const targetSessionId = row.targetThreadSessionId ?? row.sessionId
    if (row.responseClientId === clientRequestId) {
      const existingMsgRow = row.state.responseMessageId
        ? db.prepare('SELECT * FROM messages WHERE id = ?').get(row.state.responseMessageId)
        : undefined
      const message = existingMsgRow ? timelineMessageFrom(db, existingMsgRow) : null
      const turn = message?.turnId ? findTask(db, message.turnId) ?? null : null
      return {
        kind: 'replayed' as const,
        body: cardRespondResponseSchema.parse({
          cardState: row.state,
          targetSessionId,
          message,
          turn,
          replayed: true,
        }),
      }
    }

    if (row.state.status !== 'open' || row.state.revision !== expectedRevision) {
      return { kind: 'conflict' as const, code: 'card_conflict' as const, cardState: row.state }
    }

    const validated = buildValidatedSubmission(row.card, request)
    if (!validated.ok) {
      return { kind: 'error' as const, status: 400 as const, code: 'invalid_card_response', message: validated.message }
    }

    if (row.targetThreadSessionId) {
      const thread = findTaskThread(db, row.targetThreadSessionId, undefined, now)
      const checkinRow = db.prepare(`
        SELECT source_turn_id FROM task_thread_checkins
        WHERE message_id = ? AND thread_session_id = ?
      `).get(messageId, row.targetThreadSessionId)
      const fresh = Boolean(
        thread
        && thread.launchState === 'started'
        && (checkinRow && typeof checkinRow.source_turn_id === 'string'
          ? isThreadFreshForSupervisor(db, row.targetThreadSessionId, checkinRow.source_turn_id)
          : true),
      )
      if (!fresh) {
        const staleUpdate = updateCardStateCas(db, {
          messageId,
          cardId,
          expectedRevision,
          status: 'stale',
          now,
        })
        const cardState = staleUpdate.cardState ?? row.state
        const cardStates = readCardStates(db, messageId)
        return {
          kind: 'stale' as const,
          code: 'thread_stale' as const,
          cardState,
          broadcast: cardStates.length > 0 ? [{ sessionId: row.sessionId, messageId, cardStates }] : [],
        }
      }

      if (!deps.workerEnabled) {
        return { kind: 'error' as const, status: 503 as const, code: 'worker_unavailable', message: 'Worker 执行器隔离能力尚未启用' }
      }
      const localId = `card:${messageId}:${cardId}`
      const admitted = admitTaskThreadMessageInTransaction(db, row.targetThreadSessionId, {
        localId,
        text: validated.userText,
        interrupt: false,
      }, {
        now,
        runEpoch: deps.epoch,
        desktopEnabled: deps.desktopEnabled,
        maxPromptBytes,
        skipStaleCards: true,
      })
      if (admitted.result !== 'created' && admitted.result !== 'existing') {
        return { kind: 'error' as const, status: 400 as const, code: admitted.result, message: '无法向目标子会话投递卡片回复' }
      }
      const cas = updateCardStateCas(db, {
        messageId,
        cardId,
        expectedRevision,
        status: 'submitted',
        response: validated.response,
        responseClientId: clientRequestId,
        responseMessageId: admitted.message.id,
        now,
      })
      if (!cas.updated) {
        return { kind: 'conflict' as const, code: 'card_conflict' as const, cardState: cas.cardState ?? row.state }
      }
      const otherStale = markThreadCardsStale(db, row.targetThreadSessionId, now)
      const broadcast = mergeBroadcasts(
        { sessionId: row.sessionId, messageId, cardStates: readCardStates(db, messageId) },
        otherStale,
      )
      return {
        kind: 'submitted_thread' as const,
        body: cardRespondResponseSchema.parse({
          cardState: cas.cardState,
          targetSessionId: row.targetThreadSessionId,
          message: admitted.message,
          turn: admitted.turn,
        }),
        admitted,
        catchupNote: `用户在主会话卡片中已回复子会话「${thread!.title}」（${row.targetThreadSessionId}）：${validated.response.summary}`,
        broadcast,
      }
    }

    const localId = `card:${messageId}:${cardId}`
    const inThread = findTaskThread(db, row.sessionId, undefined, now)
    if (inThread) {
      if (!deps.workerEnabled) {
        return { kind: 'error' as const, status: 503 as const, code: 'worker_unavailable', message: 'Worker 执行器隔离能力尚未启用' }
      }
      const admitted = admitTaskThreadMessageInTransaction(db, row.sessionId, {
        localId,
        text: validated.userText,
        replyToMessageId: messageId,
        interrupt: false,
      }, {
        now,
        runEpoch: deps.epoch,
        desktopEnabled: deps.desktopEnabled,
        maxPromptBytes,
      })
      if (admitted.result !== 'created' && admitted.result !== 'existing') {
        return { kind: 'error' as const, status: 400 as const, code: admitted.result, message: '无法投递卡片回复' }
      }
      const cas = updateCardStateCas(db, {
        messageId,
        cardId,
        expectedRevision,
        status: 'submitted',
        response: validated.response,
        responseClientId: clientRequestId,
        responseMessageId: admitted.message.id,
        now,
      })
      if (!cas.updated) {
        return { kind: 'conflict' as const, code: 'card_conflict' as const, cardState: cas.cardState ?? row.state }
      }
      const staleCards = admitted.result === 'created' && 'staleCards' in admitted ? admitted.staleCards : undefined
      const broadcast = mergeBroadcasts(
        { sessionId: row.sessionId, messageId, cardStates: readCardStates(db, messageId) },
        staleCards,
      )
      return {
        kind: 'submitted_thread' as const,
        body: cardRespondResponseSchema.parse({
          cardState: cas.cardState,
          targetSessionId: row.sessionId,
          message: admitted.message,
          turn: admitted.turn,
        }),
        admitted,
        broadcast,
      }
    }

    const admitted = admitPrimaryMessageInTransaction(db, row.sessionId, {
      localId,
      text: validated.userText,
      replyToMessageId: messageId,
    }, {
      now,
      runEpoch: deps.epoch,
      deterministic: !deps.routerEnabled(),
      desktop: false,
      maxPromptBytes,
      desktopEnabled: deps.desktopEnabled,
      canDispatch: deps.canDispatch,
    })
    if (admitted.result !== 'created' && admitted.result !== 'existing') {
      return { kind: 'error' as const, status: 400 as const, code: admitted.result, message: '无法投递卡片回复' }
    }
    const cas = updateCardStateCas(db, {
      messageId,
      cardId,
      expectedRevision,
      status: 'submitted',
      response: validated.response,
      responseClientId: clientRequestId,
      responseMessageId: admitted.message.id,
      now,
    })
    if (!cas.updated) {
      return { kind: 'conflict' as const, code: 'card_conflict' as const, cardState: cas.cardState ?? row.state }
    }
    const broadcast = [{ sessionId: row.sessionId, messageId, cardStates: readCardStates(db, messageId) }]
    return {
      kind: 'submitted_primary' as const,
      body: cardRespondResponseSchema.parse({
        cardState: cas.cardState,
        targetSessionId: row.sessionId,
        message: admitted.message,
        turn: admitted.turn,
      }),
      admitted,
      broadcast,
    }
  })

  if (txResult.kind === 'error') {
    return { ok: false, status: txResult.status, code: txResult.code, message: txResult.message }
  }
  if (txResult.kind === 'replayed') {
    return { ok: true, status: 200, body: txResult.body }
  }
  if (txResult.kind === 'conflict') {
    return { ok: false, status: 409, code: txResult.code, cardState: txResult.cardState }
  }
  if (txResult.kind === 'stale') {
    for (const item of txResult.broadcast) {
      events.persistent({ type: 'message.cards_updated', ...item })
    }
    return { ok: false, status: 409, code: txResult.code, cardState: txResult.cardState }
  }

  for (const item of txResult.broadcast) {
    events.persistent({ type: 'message.cards_updated', ...item })
  }
  if (txResult.kind === 'submitted_thread') {
    if (txResult.admitted.result === 'created') {
      if ('resolvedCheckins' in txResult.admitted && txResult.admitted.resolvedCheckins) {
        events.persistent({ type: 'task_thread.checkin_resolved', ...txResult.admitted.resolvedCheckins })
      }
      deps.onThreadAdmitted(txResult.admitted)
    }
    if (txResult.catchupNote) deps.recordCatchup?.(txResult.catchupNote)
    return { ok: true, status: 200, body: txResult.body }
  }

  if (txResult.admitted.result === 'created') {
    deps.onPrimaryAdmitted(txResult.admitted)
  }
  return { ok: true, status: 200, body: txResult.body }
}
