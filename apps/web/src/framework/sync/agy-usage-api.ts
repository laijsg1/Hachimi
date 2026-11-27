import { agyUsageResponseSchema } from '@hachimi/protocol'
import type { ScopedConnection } from '../storage.ts'
import { connectionRequest } from './gateway-transport.ts'

export async function fetchAgyUsage(connection: ScopedConnection, forceRefresh: boolean, signal: AbortSignal) {
  const path = forceRefresh ? 'agy/usage?refresh=1' : 'agy/usage'
  return agyUsageResponseSchema.parse(await connectionRequest(connection, signal)(path, { timeoutMs: 20_000 }))
}
