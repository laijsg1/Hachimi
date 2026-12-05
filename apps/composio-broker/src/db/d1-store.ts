import { StoreUnavailableError } from '../store-types.ts'
import type { Installation, InstallationStore, TimingSafeEqual } from '../store-types.ts'

type D1StatementLike = {
  bind(...values: (string | number)[]): D1StatementLike
  first<T>(): Promise<T | null>
  run(): Promise<unknown>
}
export type D1DatabaseLike = { prepare(sql: string): D1StatementLike }

function bytes(hash: string) {
  return Uint8Array.from(hash.match(/../gu) ?? [], (part) => Number.parseInt(part, 16))
}

export function openD1Store(db: D1DatabaseLike, options: {
  timingSafeEqual: TimingSafeEqual
  schedule?: (promise: Promise<void>) => void
  touchIntervalMs?: number
}): InstallationStore {
  const interval = options.touchIntervalMs ?? 3_600_000
  async function execute<T>(operation: () => Promise<T>) {
    try { return await operation() } catch { throw new StoreUnavailableError() }
  }
  return {
    async insert(installation, tokenHash, now) {
      await execute(() => db.prepare('INSERT INTO installations (id, token_hash, composio_user_id, created_at_ms, last_seen_at_ms) VALUES (?, ?, ?, ?, ?)')
        .bind(installation.id, tokenHash, installation.composioUserId, now, now).run())
    },
    async authenticate(tokenHash, now) {
      const found = await execute(() => db.prepare('SELECT * FROM installations WHERE token_hash = ?')
        .bind(tokenHash).first<{
          id: string
          token_hash: string
          composio_user_id?: string
          composioUserId?: string
          last_seen_at_ms?: number
          lastSeenAtMs?: number
          disabled_at_ms?: number | null
          disabledAtMs?: number | null
        }>())
      if (!options.timingSafeEqual(bytes(tokenHash), bytes(found?.token_hash ?? '0'.repeat(64))) || !found) return
      const disabledAt = found.disabled_at_ms ?? found.disabledAtMs
      if (disabledAt != null) return
      const composioUserId = found.composio_user_id ?? found.composioUserId
      if (!composioUserId) return
      const lastSeenAt = found.last_seen_at_ms ?? found.lastSeenAtMs ?? 0
      if (now - lastSeenAt >= interval) {
        const touch = execute(async () => {
          await db.prepare('UPDATE installations SET last_seen_at_ms = max(last_seen_at_ms, ?) WHERE id = ? AND last_seen_at_ms <= ?')
            .bind(now, found.id, now - interval).run()
        })
        if (options.schedule) options.schedule(touch)
        else await touch
      }
      return { id: found.id, composioUserId }
    },
  }
}
