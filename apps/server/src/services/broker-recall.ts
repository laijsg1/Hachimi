import type { McpServer } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { recallContext, recallQueryTokens } from '../db/context-recall.ts'
import type { RecallBoundary } from '../db/context-recall.ts'
import type { openDatabase } from '../db/database.ts'
import { readFrozenContext } from '../db/primary-read.ts'
import { readState } from '../db/runtime-state.ts'
import { limitBytes } from '../db/context-text.ts'
import type { VaultStore } from '../security/vault-store.ts'
import type { createBrokerGrants } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { cleanValue, withRedactor } from './connector-redaction.ts'
import { contextEnvelope } from './context-envelope.ts'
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

export const brokerServerName = (index: number) => index === 0 ? 'hachimi' : 'hachimi_' + index

export function recallEnabled(db: ReturnType<typeof openDatabase>, task: TurnV2) {
  return task.source === 'worker' && task.sessionId === readState(db, 'primary_session_id')
}

export function mountRecall(db: ReturnType<typeof openDatabase>, grants: ReturnType<typeof createBrokerGrants>, url: string, task: TurnV2,
  progress: TurnProgress, signal: AbortSignal, index: number) {
  if (!recallEnabled(db, task)) return
  const snapshot = readFrozenContext(db, task.id)
  const grant = grants.issue({
    turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation, recall: true,
    sessionId: task.sessionId, watermarkSeq: task.inputWatermarkSeq, maxSettledOrder: snapshot.maxSettledOrder,
  }, task, progress, signal)
  const server = { type: 'http', name: brokerServerName(index), url,
    headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }],
  } satisfies McpServer
  return { server, revoke: grant.revoke }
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
  input: z.output<typeof recallInput>) {
  if (vault.status().status !== 'ready') return locked
  const envelope = contextEnvelope()
  return withRedactor(vault, (redact) => {
    const rows = recallContext(db, boundary, input).map((row) =>
      cleanValue({ ...row, reports: JSON.parse(String(row.reports)) }, redact) as Record<string, unknown>)
    const tokens = recallQueryTokens(input.query ?? '').map((token) => token.toLowerCase()).sort((a, b) => b.length - a.length)
    const payload = { dataOnly: true, available: true, entries: [] as string[] }
    for (const [index, row] of rows.entries()) {
      const { extract, ...summary } = row
      const budget = Math.floor((outputLimit - wireBytes(payload) - 8) / (rows.length - index))
      const lines = Object.entries(summary).filter(([, value]) => value !== '' && (!Array.isArray(value) || value.length))
        .map(([key, value]) => {
          const fieldBudget = Math.floor(budget / 4)
          const text = typeof value === 'string' ? nearMatch(value, tokens, fieldBudget) : JSON.stringify(value)
          return key + ': ' + limitBytes(text, fieldBudget)
        })
      if (typeof extract === 'string' && extract) lines.push('report_extract: ' + nearMatch(extract, tokens, Math.floor(budget / 3)))
      const entry = envelope(lines.join('\n'), budget, entryBytes)
      if (entry) payload.entries.push(entry)
    }
    return payload
  })
}

export function readRecall(db: ReturnType<typeof openDatabase>, vault: VaultStore, boundary: RecallBoundary, params: unknown) {
  const parsed = recallInput.safeParse(params)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  try {
    return projectedRecall(db, vault, boundary, parsed.data)
  } catch {
    if (vault.status().status !== 'ready') return locked
    throw new BrokerError(500, 'broker_recall_failed')
  }
}

export function dispatchRecall(db: ReturnType<typeof openDatabase>, vault: VaultStore, boundary: RecallBoundary, { method, params }: BrokerRpc) {
  if (method === 'tools/list') return { tools: [recallDefinition] }
  if (method !== 'tools/call') throw new BrokerError(400, 'broker_method_unknown')
  const parsed = recallCall.safeParse(params)
  if (!parsed.success) throw new BrokerError(400, 'broker_params_invalid')
  return recallResult(readRecall(db, vault, boundary, parsed.data.arguments))
}
