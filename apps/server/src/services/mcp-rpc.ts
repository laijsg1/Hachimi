import { z } from 'zod'
import { extractErrorMessage } from './upstream-error.ts'

const envelope = z.object({ jsonrpc: z.literal('2.0'), id: z.string(), result: z.unknown().optional(), error: z.unknown().optional() })

export function mcpReply(data: string, id: string): { ok: true; result: unknown } | { ok: false; error?: string } | undefined {
  try {
    const parsed = envelope.safeParse(JSON.parse(data))
    if (parsed.success && parsed.data.id === id) {
      if (parsed.data.error !== undefined || !Object.hasOwn(parsed.data, 'result')) {
        const message = extractErrorMessage(parsed.data.error)
        return { ok: false, ...(message && { error: message }) }
      }
      return { ok: true, result: parsed.data.result }
    }
  } catch {
    return undefined
  }
}

export type McpReply = ReturnType<typeof mcpReply>
export type BeforeConnectorSend = (call: boolean) => Readonly<Record<string, string>> | undefined
export type McpRequest = (method: string, params?: object, notification?: boolean, authorizeCall?: boolean) => Promise<unknown>
