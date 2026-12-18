import type { McpServer } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { isRecallSession, recallContext, recallQueryTokens, recallSource } from '../db/context-recall.ts'
import type { RecallBoundary } from '../db/context-recall.ts'
import { readTransaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import { deliveryExternallyForgotten, recordStatelessRouterPrompt } from '../db/memory-privacy.ts'
import { recallArchivalMemories } from '../db/memory-archival-recall.ts'
import { readFrozenContext } from '../db/primary-read.ts'
import { resolveWorkerRecallDelivery } from '../db/session-bindings.ts'
import { limitBytes } from '../db/context-text.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { createBrokerGrants } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { cleanValue, withRedactor } from './connector-redaction.ts'
import { formatOccurredAt, recallSourceText, routerPage, routerReadbackInput } from './router-readback.ts'
import type { RouterPointer } from './router-readback.ts'
import { routerDigest } from './router-projection.ts'
import { contextEnvelope } from './context-envelope.ts'
import { classifyRecallPayload, observeRecall } from '../observability-types.ts'
import type { RecallObservation, RecallObserver, RecallRetrievedRef } from '../observability-types.ts'

export type RecallRetrievedInfo = {
  retrievedIds: RecallRetrievedRef[]
  candidateCount?: number
  memoryRefUnavailable?: boolean
  retrievedMemoryHandles?: string[]
}

export type RecallRetrievedCallback = (info: RecallRetrievedInfo) => void
import type { TurnProgress } from './turn-progress.ts'

export const recallFields = z.strictObject({
  workerTurnId: z.string().trim().min(1).max(160).optional(),
  aroundSeq: z.int().positive().optional(),
  query: z.string().trim().min(1).max(256).optional(),
})
const recallInput = recallFields.refine(({ workerTurnId, aroundSeq, query }) => Boolean(workerTurnId || aroundSeq || query))
const recallCall = z.strictObject({
  name: z.literal('recall_context'),
  arguments: recallInput,
  _meta: z.record(z.string(), z.unknown()).optional(),
})

export const recallDefinition = {
  name: 'recall_context',
  description: '查询已结案对话、归档长期记忆与 Worker 报告。',
  inputSchema: { ...z.toJSONSchema(recallFields, { io: 'input' }),
    anyOf: [{ required: ['workerTurnId'] }, { required: ['aroundSeq'] }, { required: ['query'] }] },
  annotations: { readOnlyHint: true },
}

export function recallEnabled(db: ReturnType<typeof openDatabase>, task: TurnV2) {
  return task.source === 'worker' && isRecallSession(db, task.sessionId)
}

export function mountRecall(db: ReturnType<typeof openDatabase>, grants: ReturnType<typeof createBrokerGrants>, url: string, task: TurnV2,
  progress: TurnProgress, signal: AbortSignal, _index: number, options?: { mode?: 'cached' | 'stateless' }) {
  if (!recallEnabled(db, task)) return
  const mode = options?.mode ?? 'stateless'
  if (mode === 'stateless') recordStatelessRouterPrompt(db, task)
  const snapshot = readFrozenContext(db, task.id)
  const grant = grants.issue({
    turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation, recall: true, mode,
    sessionId: task.sessionId, watermarkSeq: task.inputWatermarkSeq, maxSettledOrder: snapshot.maxSettledOrder,
    memoryRevision: task.memoryRevision,
  }, task, progress, signal)
  const server = { type: 'http', name: 'hachimi', url,
    headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }],
  } satisfies McpServer
  return { server, revoke() {
    grant.revoke()
    return grant.drain()
  } }
}

const outputLimit = 6 * 1024
const locked = { dataOnly: true, available: false, reason: 'vault_locked' } as const

const recallResult = (payload: object) => ({ content: [{ type: 'text', text: JSON.stringify(payload) }] })
const wireBytes = (payload: object) => Buffer.byteLength(JSON.stringify(recallResult(payload)))
const entryBytes = (entry: string) => Buffer.byteLength(JSON.stringify(JSON.stringify(entry)))

function nearMatch(text: string, tokens: readonly string[], budget: number) {
  if (!tokens.length || Buffer.byteLength(text) <= budget) return text
  const lower = text.toLowerCase()
  for (const token of tokens) {
    const offset = lower.indexOf(token)
    if (offset === -1) continue
    const start = Math.max(0, offset - Math.floor(budget / 16))
    return start ? '…' + text.slice(start) : text
  }
  return text
}

function projectedRecall(db: ReturnType<typeof openDatabase>, vault: VaultStore, boundary: RecallBoundary,
  input: z.output<typeof recallInput>, router = false, semanticTimeZone?: string, onRetrieved?: RecallRetrievedCallback,
  credentials?: readonly string[]) {
  if (vault.status().status !== 'ready') return locked
  const envelope = contextEnvelope()
  return withRedactor(vault, (redact) => {
    if (vault.status().status !== 'ready') return locked
    const rows = recallContext(db, boundary, input, redact).map(({ occurred_at_ms: occurredAtMs, ...rest }) => {
      const occurredAt = formatOccurredAt(occurredAtMs, semanticTimeZone)
      return {
        occurredAt: occurredAt ? redact(occurredAt) : undefined,
        row: cleanValue({ ...rest, reports: JSON.parse(String(rest.reports)) }, redact) as Record<string, unknown>,
      }
    })
    const archivalHits = input.query
      && typeof boundary.memoryRevision === 'number'
      && Number.isSafeInteger(boundary.memoryRevision)
      && boundary.memoryRevision >= 0
      ? recallArchivalMemories(db, {
          revision: boundary.memoryRevision,
          query: input.query,
          redact,
          limit: 6,
          maxBytes: 2048,
        })
      : []
    const archivalReserve = archivalHits.length > 0 ? Math.min(2048, Math.floor(outputLimit / 2)) : 0
    const rowsBudgetLimit = outputLimit - archivalReserve
    const tokens = recallQueryTokens(input.query ?? '').map((token) => token.toLowerCase()).sort((a, b) => b.length - a.length)
    const pointers: { truncated: true; pointer: RouterPointer }[] = []
    const payload = { dataOnly: true, available: true, entries: [] as string[], ...(router && { pointers }) }
    if (router) {
      const minEntriesReserve = rows.length * entryBytes(envelope('occurredAt: 9999-12-31', rowsBudgetLimit, entryBytes))
      for (const { row } of rows) {
        if ((row.kind !== 'worker' && row.kind !== 'exchange') || typeof row.id !== 'string') continue
        const source = recallSource(db, boundary, row.kind, row.id)
        if (!source) continue
        const body = recallSourceText(source, redact)
        const pointer: RouterPointer = {
          kind: row.kind, sessionId: String(source.session_id), id: row.id, seq: Number(source.seq),
          settledOrder: Number(source.settled_order), version: routerDigest(body),
        }
        pointers.push({ truncated: true, pointer })
        if (wireBytes(payload) + minEntriesReserve > rowsBudgetLimit) pointers.pop()
      }
    }
    const retrievedIds: RecallRetrievedRef[] = []
    const retrievedMemoryHandles: string[] = []
    let memoryRefUnavailable = false
    for (const [index, { occurredAt, row }] of rows.entries()) {
      const { extract, ...summary } = row
      const budget = Math.floor((rowsBudgetLimit - wireBytes(payload)) / (rows.length - index))
      if (budget <= 0) break
      const fieldBudget = Math.floor(budget / 4)
      const lines: string[] = []
      if (occurredAt) lines.push('occurredAt: ' + occurredAt)
      for (const [key, value] of Object.entries(summary)) {
        if (value === '' || value === null || value === undefined || (Array.isArray(value) && !value.length)) continue
        const text = typeof value === 'string' ? nearMatch(value, tokens, fieldBudget) : JSON.stringify(value)
        lines.push(key + ': ' + limitBytes(text, fieldBudget))
      }
      if (typeof extract === 'string' && extract) lines.push('report_extract: ' + nearMatch(extract, tokens, Math.floor(budget / 3)))
      const entry = envelope(lines.join('\n'), budget, entryBytes)
      if (entry) {
        payload.entries.push(entry)
        if ((row.kind === 'exchange' || row.kind === 'worker') && typeof row.id === 'string') {
          retrievedIds.push({ kind: row.kind, id: row.id })
        }
      }
    }
    if (router && archivalHits.length > 0) {
      const minArchivalReserve = archivalHits.length * entryBytes(envelope('[archived_memory]', outputLimit, entryBytes))
      for (const hit of archivalHits) {
        if (!hit.pointerEligible) continue
        const parsedPointer = routerReadbackInput.safeParse({
          pointer: { kind: 'memory', category: hit.category, factKey: hit.factKey },
        })
        if (!parsedPointer.success) continue
        pointers.push({ truncated: true, pointer: parsedPointer.data.pointer })
        if (wireBytes(payload) + minArchivalReserve > outputLimit) pointers.pop()
      }
    }
    for (const [index, hit] of archivalHits.entries()) {
      const budget = Math.floor((outputLimit - wireBytes(payload)) / (archivalHits.length - index))
      if (budget <= 0) break
      const header = hit.handle ? `[archived_memory handle=${hit.handle}]` : '[archived_memory]'
      const metaLines = [
        header,
        `category: ${hit.category}`,
        ...(hit.factKey ? [`factKey: ${limitBytes(hit.factKey, Math.max(48, Math.floor(budget / 4)))}`] : []),
      ]
      const contentBudget = Math.max(64, budget - Buffer.byteLength(metaLines.join('\n')) - 96)
      const entryText = [...metaLines, `content: ${nearMatch(hit.content, tokens, contentBudget)}`].join('\n')
      const entry = envelope(entryText, budget, entryBytes)
      if (entry) {
        payload.entries.push(entry)
        if (wireBytes(payload) > outputLimit) {
          payload.entries.pop()
          break
        }
        if (hit.handle) {
          retrievedIds.push({ kind: 'memory', id: hit.handle })
          retrievedMemoryHandles.push(hit.handle)
        } else {
          memoryRefUnavailable = true
        }
      }
    }
    onRetrieved?.({
      retrievedIds,
      candidateCount: rows.length + archivalHits.length,
      ...(memoryRefUnavailable && { memoryRefUnavailable: true }),
      ...(retrievedMemoryHandles.length > 0 && { retrievedMemoryHandles }),
    })
    return payload
  }, { credentials })
}

export function readRecall(db: ReturnType<typeof openDatabase>, vault: VaultStore, boundary: RecallBoundary,
  params: unknown, router = false, semanticTimeZone?: string, onRetrieved?: RecallRetrievedCallback,
  credentials?: readonly string[]) {
  if (router && params && typeof params === 'object' && 'pointer' in params) {
    const { pointer, cursor = 0 } = routerReadbackInput.parse(params)
    if (pointer.kind !== 'worker' && pointer.kind !== 'exchange') throw new BrokerError(400, 'broker_params_invalid')
    if (vault.status().status !== 'ready') return locked
    const source = recallSource(db, boundary, pointer.kind, pointer.id)
    if (!source || source.session_id !== pointer.sessionId || source.seq !== pointer.seq || source.settled_order !== pointer.settledOrder) {
      throw new BrokerError(403, 'broker_recall_denied')
    }
    return withRedactor(vault, (redact) => {
      const body = recallSourceText(source, redact)
      if (routerDigest(body) !== pointer.version) throw new BrokerError(403, 'broker_recall_denied')
      const page = routerPage(body, cursor, pointer)
      if ('error' in page) return page
      onRetrieved?.({
        retrievedIds: [{ kind: pointer.kind, id: pointer.id }],
        candidateCount: 1,
      })
      const occurredAt = formatOccurredAt(source.occurred_at_ms, semanticTimeZone)
      return occurredAt ? { ...page, occurredAt: redact(occurredAt) } : page
    }, { credentials })
  }
  const parsed = recallInput.safeParse(params)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  try {
    return projectedRecall(db, vault, boundary, parsed.data, router, semanticTimeZone, onRetrieved, credentials)
  } catch {
    if (vault.status().status !== 'ready') return locked
    throw new BrokerError(500, 'broker_recall_failed')
  }
}

export function dispatchRecall(
  db: ReturnType<typeof openDatabase>,
  vault: VaultStore,
  boundary: RecallBoundary,
  { method, params }: BrokerRpc,
  recallObserver?: RecallObserver,
  semanticTimeZone?: string,
  credentials?: readonly string[],
  task?: TurnV2,
  recallMode?: 'cached' | 'stateless',
) {
  if (method === 'tools/list') return { tools: [recallDefinition] }
  if (method !== 'tools/call') throw new BrokerError(400, 'broker_method_unknown')
  const started = performance.now()
  try {
    const parsed = recallCall.safeParse(params)
    if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
    let retrievedInfo: RecallRetrievedInfo | undefined
    const run = () => {
      let effectiveBoundary = boundary
      if (task) {
        if (deliveryExternallyForgotten(db, task)) throw new BrokerError(403, 'broker_recall_denied')
        const deliveryState = resolveWorkerRecallDelivery(db, task, recallMode ?? 'stateless')
        if (deliveryState.status === 'denied') throw new BrokerError(403, 'broker_recall_denied')
        effectiveBoundary = { ...boundary, memoryRevision: deliveryState.memoryRevision }
      }
      return readRecall(
        db,
        vault,
        effectiveBoundary,
        parsed.data.arguments,
        false,
        semanticTimeZone,
        (info) => { retrievedInfo = info },
        credentials,
      )
    }
    const payload = db.isTransaction ? run() : readTransaction(db, run)
    const classified = classifyRecallPayload(payload)
    const observation: RecallObservation & { retrievedMemoryHandles?: string[] } = {
      caller: 'worker',
      toolName: 'recall_context',
      mode: 'query',
      outcome: classified.outcome,
      resultCount: classified.resultCount,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
      sessionId: boundary.sessionId,
      ...(classified.outcome !== 'error' && {
        ...(retrievedInfo?.candidateCount !== undefined && { candidateCount: retrievedInfo.candidateCount }),
        retrievedIds: retrievedInfo?.retrievedIds ?? [],
        ...(retrievedInfo?.retrievedMemoryHandles?.length && {
          retrievedMemoryHandles: retrievedInfo.retrievedMemoryHandles,
        }),
      }),
    }
    observeRecall(recallObserver, observation)
    return recallResult(payload)
  } catch (error) {
    observeRecall(recallObserver, {
      caller: 'worker',
      toolName: 'recall_context',
      mode: 'query',
      outcome: 'error',
      resultCount: 0,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
      sessionId: boundary.sessionId,
    })
    throw error
  }
}
