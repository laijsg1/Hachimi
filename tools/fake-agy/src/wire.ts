import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { z } from 'zod'

const id = z.union([z.string(), z.number()])
const wireSchema = z.union([
  z.strictObject({ jsonrpc: z.literal('2.0'), method: z.string(), id: id.optional(), params: z.unknown().optional() }),
  z.strictObject({ jsonrpc: z.literal('2.0'), id, result: z.unknown() }),
  z.strictObject({ jsonrpc: z.literal('2.0'), id, error: z.unknown() }),
])

export type RpcId = z.infer<typeof id>

function capture(direction: string, line: string) {
  const log = process.env.FAKE_AGY_WIRE_LOG
  if (log) appendFileSync(log, JSON.stringify({ pid: process.pid, direction, line }) + '\n', { mode: 0o600 })
}

export function resultStderr(text: string) {
  const line = text + '\n'
  const log = process.env.FAKE_AGY_WIRE_LOG
  if (log) appendFileSync(log + '.stderr', line, { mode: 0o600 })
  process.stderr.write(line)
}

export function send(message: Record<string, unknown>) {
  const line = JSON.stringify({ jsonrpc: '2.0', ...message })
  capture('out', line)
  process.stdout.write(line + '\n')
}

export function sendError(id: RpcId | null, code: number, message: string, data?: unknown) {
  send({ id, error: { code, message, data } })
}

export async function* incoming() {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of reader) {
    if (!line.trim()) continue
    capture('in', line)
    let json: unknown
    try {
      json = JSON.parse(line)
    } catch {
      sendError(null, -32700, 'Parse error')
      continue
    }
    const result = wireSchema.safeParse(json)
    if (result.success) yield result.data
    else sendError(null, -32600, 'Invalid request')
  }
}
