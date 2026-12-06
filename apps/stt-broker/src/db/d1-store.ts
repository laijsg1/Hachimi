import type { TimingSafeEqual } from '../worker-types.ts'
import {
  computeCents,
  computeSecondsFromPcmBytes,
  StoreUnavailableError,
  type SttStore,
} from './store-types.ts'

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
  batch?(statements: D1StatementLike[]): Promise<unknown[]>
}

type InstallationRow = {
  id: string
  token_hash: string
  last_seen_at_ms?: number
  disabled_at_ms?: number | null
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
}): SttStore {
  const interval = options.touchIntervalMs ?? 3_600_000

  async function execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch {
      throw new StoreUnavailableError()
    }
  }

  async function runBatch(statements: D1StatementLike[]): Promise<void> {
    if (db.batch) {
      await db.batch(statements)
      return
    }
    for (const statement of statements) {
      await statement.run()
    }
  }

  async function rollbackDevice(installationId: string, dayUtc: string, seconds: number): Promise<void> {
    await db.prepare(
      'UPDATE usage_daily SET reserved_seconds = max(0, reserved_seconds - ?) WHERE installation_id = ? AND day_utc = ?',
    ).bind(seconds, installationId, dayUtc).run().catch(() => undefined)
  }

  async function rollbackGlobal(dayUtc: string, seconds: number): Promise<void> {
    await db.prepare(
      'UPDATE usage_global_daily SET reserved_seconds = max(0, reserved_seconds - ?) WHERE day_utc = ?',
    ).bind(seconds, dayUtc).run().catch(() => undefined)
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
      if (!matches || !found || found.disabled_at_ms != null) return undefined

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
      return { id: found.id }
    },

    async acquireSessionLease(installationId, sessionId, nowMs, ttlMs) {
      const expiresAtMs = nowMs + ttlMs
      const result = await execute(() => db.prepare(
        `INSERT INTO active_leases (installation_id, session_id, expires_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(installation_id) DO UPDATE SET
           session_id = excluded.session_id,
           expires_at_ms = excluded.expires_at_ms
         WHERE active_leases.expires_at_ms <= ?`,
      ).bind(installationId, sessionId, expiresAtMs, nowMs).run())
      return hasChanges(result)
    },

    async releaseSessionLease(installationId, sessionId) {
      await execute(() => db.prepare(
        'DELETE FROM active_leases WHERE installation_id = ? AND session_id = ?',
      ).bind(installationId, sessionId).run())
    },

    async reserveQuota(input) {
      const reservedSeconds = Math.max(0, Math.trunc(input.maxSessionSeconds))
      const reservedCents = computeCents(reservedSeconds, input.centsPerMinute)
      let deviceReserved = false
      let globalReserved = false

      return execute(async () => {
        try {
          await runBatch([
            db.prepare(
              'INSERT OR IGNORE INTO usage_daily (installation_id, day_utc, used_seconds, reserved_seconds) VALUES (?, ?, 0, 0)',
            ).bind(input.installationId, input.dayUtc),
            db.prepare(
              'INSERT OR IGNORE INTO usage_global_daily (day_utc, used_seconds, reserved_seconds) VALUES (?, 0, 0)',
            ).bind(input.dayUtc),
            db.prepare(
              'INSERT OR IGNORE INTO usage_monthly (month_utc, provider, used_cents, reserved_cents) VALUES (?, ?, 0, 0)',
            ).bind(input.monthUtc, input.provider),
          ])

          const deviceRes = await db.prepare(
            `UPDATE usage_daily
             SET reserved_seconds = reserved_seconds + ?
             WHERE installation_id = ? AND day_utc = ?
               AND used_seconds + reserved_seconds + ? <= ?`,
          ).bind(
            reservedSeconds,
            input.installationId,
            input.dayUtc,
            reservedSeconds,
            input.maxDailyDeviceSeconds,
          ).run()
          if (!hasChanges(deviceRes)) {
            return { ok: false, reason: 'device_daily_limit' }
          }
          deviceReserved = true

          const globalRes = await db.prepare(
            `UPDATE usage_global_daily
             SET reserved_seconds = reserved_seconds + ?
             WHERE day_utc = ?
               AND used_seconds + reserved_seconds + ? <= ?`,
          ).bind(
            reservedSeconds,
            input.dayUtc,
            reservedSeconds,
            input.maxDailyGlobalSeconds,
          ).run()
          if (!hasChanges(globalRes)) {
            await rollbackDevice(input.installationId, input.dayUtc, reservedSeconds)
            deviceReserved = false
            return { ok: false, reason: 'global_daily_limit' }
          }
          globalReserved = true

          const monthlyRes = await db.prepare(
            `UPDATE usage_monthly
             SET reserved_cents = reserved_cents + ?
             WHERE month_utc = ? AND provider = ?
               AND used_cents + reserved_cents + ? <= ?`,
          ).bind(
            reservedCents,
            input.monthUtc,
            input.provider,
            reservedCents,
            input.monthlyCapCents,
          ).run()
          if (!hasChanges(monthlyRes)) {
            await rollbackGlobal(input.dayUtc, reservedSeconds)
            globalReserved = false
            await rollbackDevice(input.installationId, input.dayUtc, reservedSeconds)
            deviceReserved = false
            return { ok: false, reason: 'monthly_budget_cap' }
          }

          return { ok: true, reservedSeconds, reservedCents }
        } catch (error) {
          if (globalReserved) await rollbackGlobal(input.dayUtc, reservedSeconds)
          if (deviceReserved) await rollbackDevice(input.installationId, input.dayUtc, reservedSeconds)
          throw error
        }
      })
    },

    async settleQuota(input) {
      const usedSeconds = computeSecondsFromPcmBytes(input.receivedPcmBytes, input.sampleRate)
      const usedCents = computeCents(usedSeconds, input.centsPerMinute)
      const statements: D1StatementLike[] = [
        db.prepare(
          `UPDATE usage_daily
           SET used_seconds = used_seconds + ?, reserved_seconds = max(0, reserved_seconds - ?)
           WHERE installation_id = ? AND day_utc = ?`,
        ).bind(usedSeconds, input.reservedSeconds, input.installationId, input.dayUtc),
        db.prepare(
          `UPDATE usage_global_daily
           SET used_seconds = used_seconds + ?, reserved_seconds = max(0, reserved_seconds - ?)
           WHERE day_utc = ?`,
        ).bind(usedSeconds, input.reservedSeconds, input.dayUtc),
        db.prepare(
          `UPDATE usage_monthly
           SET used_cents = used_cents + ?, reserved_cents = max(0, reserved_cents - ?)
           WHERE month_utc = ? AND provider = ?`,
        ).bind(usedCents, input.reservedCents, input.monthUtc, input.provider),
      ]
      if (input.releaseLease !== false) {
        statements.push(
          db.prepare('DELETE FROM active_leases WHERE installation_id = ? AND session_id = ?')
            .bind(input.installationId, input.sessionId),
        )
      }
      await execute(() => runBatch(statements))
      return { usedSeconds, usedCents }
    },
  }
}
