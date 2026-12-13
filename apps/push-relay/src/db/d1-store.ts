import type { TimingSafeEqual } from '../worker-types.ts'
import { StoreUnavailableError, type PushStore } from './store-types.ts'

export type D1RunResult = {
  success?: boolean
  meta?: { changes?: number }
}

export type D1StatementLike = {
  bind(...values: (string | number)[]): D1StatementLike
  first<T>(): Promise<T | null>
  run(): Promise<D1RunResult | unknown>
}

export type D1DatabaseLike = {
  prepare(sql: string): D1StatementLike
  batch(statements: D1StatementLike[]): Promise<unknown[]>
}

type InstallationRow = {
  id: string
  token_hash: string
  last_seen_at_ms?: number
  disabled_at_ms?: number | null
}

type CountRow = {
  count: number
}

function bytes(hash: string): Uint8Array {
  return Uint8Array.from(hash.match(/../gu) ?? [], (part) => Number.parseInt(part, 16))
}

function hasChanges(result: unknown): boolean {
  if (result && typeof result === 'object' && 'meta' in result) {
    const meta = (result as { meta?: { changes?: unknown } }).meta
    return typeof meta?.changes === 'number' && meta.changes > 0
  }
  return false
}

export function openD1Store(db: D1DatabaseLike, options: {
  timingSafeEqual: TimingSafeEqual
  schedule?: (promise: Promise<void>) => void
  touchIntervalMs?: number
}): PushStore {
  const interval = options.touchIntervalMs ?? 3_600_000

  async function execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch {
      throw new StoreUnavailableError()
    }
  }

  return {
    async insertInstallation(id, tokenHash, nowMs) {
      await execute(() => db.prepare(
        'INSERT INTO installations (id, token_hash, created_at_ms, last_seen_at_ms) VALUES (?, ?, ?, ?)',
      ).bind(id, tokenHash, nowMs, nowMs).run())
    },

    async authenticate(tokenHash, nowMs) {
      const found = await execute(() => db.prepare(
        'SELECT id, token_hash, last_seen_at_ms, disabled_at_ms FROM installations WHERE token_hash = ?',
      ).bind(tokenHash).first<InstallationRow>())

      const matches = options.timingSafeEqual(bytes(tokenHash), bytes(found?.token_hash ?? '0'.repeat(64)))
      if (!matches || !found) return { status: 'not_found' }
      if (found.disabled_at_ms != null) return { status: 'disabled' }

      const lastSeenAt = found.last_seen_at_ms ?? 0
      if (nowMs - lastSeenAt >= interval) {
        const touch = execute(async () => {
          await db.prepare(
            'UPDATE installations SET last_seen_at_ms = max(last_seen_at_ms, ?) WHERE id = ? AND last_seen_at_ms <= ?',
          ).bind(nowMs, found.id, nowMs - interval).run()
        })
        if (options.schedule) options.schedule(touch)
        else await touch
      }
      return { status: 'ok', id: found.id }
    },

    async consumePushQuota(input) {
      return execute(async () => {
        const results = await db.batch([
          db.prepare(
            'INSERT OR IGNORE INTO push_usage_daily (installation_id, day_utc, count) VALUES (?, ?, 0)',
          ).bind(input.installationId, input.dayUtc),
          db.prepare(
            'INSERT OR IGNORE INTO push_usage_global_daily (day_utc, count) VALUES (?, 0)',
          ).bind(input.dayUtc),
          db.prepare(
            `UPDATE push_usage_daily
             SET count = count + 1
             WHERE installation_id = ? AND day_utc = ?
               AND count < ?
               AND (SELECT count FROM push_usage_global_daily WHERE day_utc = ?) < ?`,
          ).bind(
            input.installationId,
            input.dayUtc,
            input.maxDailyDevicePushes,
            input.dayUtc,
            input.maxDailyGlobalPushes,
          ),
          db.prepare(
            `UPDATE push_usage_global_daily
             SET count = count + 1
             WHERE day_utc = ? AND count < ? AND changes() > 0`,
          ).bind(input.dayUtc, input.maxDailyGlobalPushes),
        ])

        if (hasChanges(results[2]) && hasChanges(results[3])) {
          return { ok: true }
        }

        const deviceRow = await db.prepare(
          'SELECT count FROM push_usage_daily WHERE installation_id = ? AND day_utc = ?',
        ).bind(input.installationId, input.dayUtc).first<CountRow>()

        if ((deviceRow?.count ?? 0) >= input.maxDailyDevicePushes) {
          return { ok: false, reason: 'device_daily_limit' }
        }
        return { ok: false, reason: 'global_daily_limit' }
      })
    },
  }
}
