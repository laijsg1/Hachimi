import { agyUsageResponseSchema } from '@hachimi/protocol'
import type { AgyUsageResponse } from '@hachimi/protocol'
import type { ScopedConnection } from '../storage.ts'
import { connectionRequest } from './gateway-transport.ts'

const snapshots = new Map<string, { connection: ScopedConnection; usage: AgyUsageResponse }>()

export function cachedAgyUsage(connection: ScopedConnection) {
  const snapshot = snapshots.get(connection.serverUrl)
  if (snapshot?.connection.signal === connection.signal && snapshot?.connection.bearerToken === connection.bearerToken) {
    return snapshot?.usage
  }
}

export function rememberAgyUsage(connection: ScopedConnection, usage: AgyUsageResponse) {
  if (connection.signal?.aborted) return
  if (!cachedAgyUsage(connection)) {
    connection.signal?.addEventListener('abort', () => forgetAgyUsage(connection), { once: true })
  }
  snapshots.set(connection.serverUrl, { connection, usage })
}

export function forgetAgyUsage(connection: ScopedConnection) {
  if (cachedAgyUsage(connection)) snapshots.delete(connection.serverUrl)
}

export async function fetchAgyUsage(connection: ScopedConnection, forceRefresh: boolean, signal: AbortSignal) {
  const path = forceRefresh ? 'agy/usage?refresh=1' : 'agy/usage'
  return agyUsageResponseSchema.parse(await connectionRequest(connection, signal)(path, { timeoutMs: 20_000 }))
}
