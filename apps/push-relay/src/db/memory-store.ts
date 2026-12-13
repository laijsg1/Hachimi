import type { TimingSafeEqual } from '../worker-types.ts'
import type { PushStore } from './store-types.ts'

type InstallationRecord = {
  id: string
  tokenHash: string
  createdAtMs: number
  lastSeenAtMs: number
  disabledAtMs: number | null
}

function bytes(hash: string): Uint8Array {
  return Uint8Array.from(hash.match(/../gu) ?? [], (part) => Number.parseInt(part, 16))
}

export function openMemoryStore(options: { timingSafeEqual: TimingSafeEqual }): PushStore & {
  disableInstallation(id: string, atMs: number): void
  seedDailyCount(installationId: string, dayUtc: string, count: number): void
  seedGlobalDailyCount(dayUtc: string, count: number): void
  getDailyCount(installationId: string, dayUtc: string): number
  getGlobalDailyCount(dayUtc: string): number
} {
  const installationsByHash = new Map<string, InstallationRecord>()
  const installationsById = new Map<string, InstallationRecord>()
  const dailyCounts = new Map<string, number>()
  const globalDailyCounts = new Map<string, number>()

  return {
    async insertInstallation(id, tokenHash, nowMs) {
      const record: InstallationRecord = {
        id,
        tokenHash,
        createdAtMs: nowMs,
        lastSeenAtMs: nowMs,
        disabledAtMs: null,
      }
      installationsByHash.set(tokenHash, record)
      installationsById.set(id, record)
    },

    async authenticate(tokenHash, nowMs) {
      const found = installationsByHash.get(tokenHash)
      const matches = options.timingSafeEqual(bytes(tokenHash), bytes(found?.tokenHash ?? '0'.repeat(64)))
      if (!matches || !found) return { status: 'not_found' }
      if (found.disabledAtMs !== null) return { status: 'disabled' }
      found.lastSeenAtMs = Math.max(found.lastSeenAtMs, nowMs)
      return { status: 'ok', id: found.id }
    },

    async consumePushQuota(input) {
      const deviceKey = `${input.installationId}\u0000${input.dayUtc}`
      const currentDevice = dailyCounts.get(deviceKey) ?? 0
      if (currentDevice >= input.maxDailyDevicePushes) {
        return { ok: false, reason: 'device_daily_limit' }
      }
      const currentGlobal = globalDailyCounts.get(input.dayUtc) ?? 0
      if (currentGlobal >= input.maxDailyGlobalPushes) {
        return { ok: false, reason: 'global_daily_limit' }
      }
      dailyCounts.set(deviceKey, currentDevice + 1)
      globalDailyCounts.set(input.dayUtc, currentGlobal + 1)
      return { ok: true }
    },

    disableInstallation(id, atMs) {
      const record = installationsById.get(id)
      if (record) record.disabledAtMs = atMs
    },

    seedDailyCount(installationId, dayUtc, count) {
      dailyCounts.set(`${installationId}\u0000${dayUtc}`, count)
    },

    seedGlobalDailyCount(dayUtc, count) {
      globalDailyCounts.set(dayUtc, count)
    },

    getDailyCount(installationId, dayUtc) {
      return dailyCounts.get(`${installationId}\u0000${dayUtc}`) ?? 0
    },

    getGlobalDailyCount(dayUtc) {
      return globalDailyCounts.get(dayUtc) ?? 0
    },
  }
}
