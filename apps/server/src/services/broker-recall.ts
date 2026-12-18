import type { McpServer } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { isRecallSession, recallContext, recallQueryTokens, recallSource } from '../db/context-recall.ts'
import type { RecallBoundary } from '../db/context-recall.ts'
import type { openDatabase } from '../db/database.ts'
import { readFrozenContext } from '../db/primary-read.ts'
import { limitBytes } from '../db/context-text.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { createBrokerGrants } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { cleanValue, withRedactor } from './connector-redaction.ts'
import { routerPage, routerReadbackInput } from './router-readback.ts'
import type { RouterPointer } from './router-readback.ts'
import { routerDigest } from './router-projection.ts'
import { contextEnvelope } from './context-envelope.ts'
import { classifyRecallPayload, formatSemanticCalendarDate, observeRecall } from '../observability-types.ts'
import type { RecallObserver, RecallRetrievedRef } from '../observability-types.ts'

export type RecallRetrievedInfo = {
  retrievedIds: RecallRetrievedRef[]
  candidateCount?: number
  memoryRefUnavailable?: boolean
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
  description: '查询已结案对话与 Worker 报告。',
  inputSchema: { ...z.toJSONSchema(recallFields, { io: 'input' }),
    anyOf: [{ required: ['workerTurnId'] }, { required: ['aroundSeq'] }, { required: ['query'] }] },
  annotations: { readOnlyHint: true },
}

export function recallEnabled(db: ReturnType<typeof openDatabase>, task: TurnV2) {
  return task.source === 'worker' && isRecallSession(db, task.sessionId)
}

export function mountRecall(db: ReturnType<typeof openDatabase>, grants: ReturnType<typeof createBrokerGrants>, url: string, task: TurnV2,
  progress: TurnProgress, signal: AbortSignal, _index: number) {
  if (!recallEnabled(db, task)) return
  const snapshot = readFrozenContext(db, task.id)
  const grant = grants.issue({
    turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation, recall: true,
    sessionId: task.sessionId, watermarkSeq: task.inputWatermarkSeq, maxSettledOrder: snapshot.maxSettledOrder,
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

function formatOccurredAt(value: unknown, semanticTimeZone?: string): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || Number.isNaN(new Date(value).getTime())) return undefined
  return formatSemanticCalendarDate(value, semanticTimeZone)
}

function projectedRecall(db: ReturnType<typeof openDatabase>, vault: VaultStore, boundary: RecallBoundary,
  input: z.output<typeof recallInput>, router = false, semanticTimeZone?: string, onRetrieved?: RecallRetrievedCallback) {
  if (vault.status().status !== 'ready') return locked
  const envelope = contextEnvelope()
  return withRedactor(vault, (redact) => {
    const rows = recallContext(db, boundary, input).map(({ occurred_at_ms: occurredAtMs, ...rest }) => {
      const occurredAt = formatOccurredAt(occurredAtMs, semanticTimeZone)
      return {
        occurredAt: occurredAt ? redact(occurredAt) : undefined,
        row: cleanValue({ ...rest, reports: JSON.parse(String(rest.reports)) }, redact) as Record<string, unknown>,
      }
    })
    const tokens = recallQueryTokens(input.query ?? '').map((token) => token.toLowerCase()).sort((a, b) => b.length - a.length)
    const pointers: { truncated: true; pointer: RouterPointer }[] = []
    const payload = { dataOnly: true, available: true, entries: [] as string[], ...(router && { pointers }) }
    if (router) {
      const minEntriesReserve = rows.length * entryBytes(envelope('occurredAt: 9999-12-31', outputLimit, entryBytes))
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
        if (wireBytes(payload) + minEntriesReserve > outputLimit) pointers.pop()
      }
    }
    const retrievedIds: RecallRetrievedRef[] = []
    for (const [index, { occurredAt, row }] of rows.entries()) {
      const { extract, ...summary } = row
      const budget = Math.floor((outputLimit - wireBytes(payload)) / (rows.length - index))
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
    onRetrieved?.({ retrievedIds, candidateCount: rows.length })
    return payload
  })
}

function recallSourceText(source: Record<string, unknown>, redact: (text: string) => string) {
  return JSON.stringify(cleanValue({
    title: source.title, body: source.body, attachments: source.attachments, reports: JSON.parse(String(source.reports)),
    extract: source.extract,
  }, redact))
}

export function readRecall(db: ReturnType<typeof openDatabase>, vault: VaultStore, boundary: RecallBoundary,
  params: unknown, router = false, semanticTimeZone?: string, onRetrieved?: RecallRetrievedCallback) {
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
    })
  }
  const parsed = recallInput.safeParse(params)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  try {
    return projectedRecall(db, vault, boundary, parsed.data, router, semanticTimeZone, onRetrieved)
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
) {
  if (method === 'tools/list') return { tools: [recallDefinition] }
  if (method !== 'tools/call') throw new BrokerError(400, 'broker_method_unknown')
  const started = performance.now()
  try {
    const parsed = recallCall.safeParse(params)
    if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
    let retrievedInfo: RecallRetrievedInfo | undefined
    const payload = readRecall(
      db,
      vault,
      boundary,
      parsed.data.arguments,
      false,
      semanticTimeZone,
      (info) => { retrievedInfo = info },
    )
    const classified = classifyRecallPayload(payload)
    observeRecall(recallObserver, {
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
      }),
    })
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
