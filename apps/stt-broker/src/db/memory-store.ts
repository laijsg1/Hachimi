import type { TimingSafeEqual } from '../worker-types.ts'
import {
  computeCents,
  computeSecondsFromPcmBytes,
  type ProviderName,
  type SttStore,
} from './store-types.ts'

type InstallationRecord = {
  id: string
  tokenHash: string
  createdAtMs: number
  lastSeenAtMs: number
  disabledAtMs: number | null
}

type SecondsBucket = {
  usedSeconds: number
  reservedSeconds: number
}

type CentsBucket = {
  usedCents: number
  reservedCents: number
}

type LeaseRecord = {
  sessionId: string
  expiresAtMs: number
}

function bytes(hash: string): Uint8Array {
  return Uint8Array.from(hash.match(/../gu) ?? [], (part) => Number.parseInt(part, 16))
}

export function openMemoryStore(options: { timingSafeEqual: TimingSafeEqual }): SttStore & {
  disableInstallation(id: string, atMs: number): void
  seedMonthlyUsage(monthUtc: string, provider: ProviderName, usedCents: number, reservedCents?: number): void
  getDailyUsage(installationId: string, dayUtc: string): SecondsBucket
  getGlobalDailyUsage(dayUtc: string): SecondsBucket
  getMonthlyUsage(monthUtc: string, provider: ProviderName): CentsBucket
  hasActiveLease(installationId: string): boolean
} {
  const installationsByHash = new Map<string, InstallationRecord>()
  const installationsById = new Map<string, InstallationRecord>()
  const dailyUsage = new Map<string, SecondsBucket>()
  const globalDailyUsage = new Map<string, SecondsBucket>()
  const monthlyUsage = new Map<string, CentsBucket>()
  const leases = new Map<string, LeaseRecord>()

  function getOrCreateDaily(installationId: string, dayUtc: string): SecondsBucket {
    const key = `${installationId}\u0000${dayUtc}`
    let bucket = dailyUsage.get(key)
    if (!bucket) {
      bucket = { usedSeconds: 0, reservedSeconds: 0 }
      dailyUsage.set(key, bucket)
    }
    return bucket
  }

  function getOrCreateGlobalDaily(dayUtc: string): SecondsBucket {
    let bucket = globalDailyUsage.get(dayUtc)
    if (!bucket) {
      bucket = { usedSeconds: 0, reservedSeconds: 0 }
      globalDailyUsage.set(dayUtc, bucket)
    }
    return bucket
  }

  function getOrCreateMonthly(monthUtc: string, provider: ProviderName): CentsBucket {
    const key = `${monthUtc}\u0000${provider}`
    let bucket = monthlyUsage.get(key)
    if (!bucket) {
      bucket = { usedCents: 0, reservedCents: 0 }
      monthlyUsage.set(key, bucket)
    }
    return bucket
  }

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
      if (!matches || !found || found.disabledAtMs !== null) return undefined
      found.lastSeenAtMs = Math.max(found.lastSeenAtMs, nowMs)
      return { id: found.id }
    },

    async acquireSessionLease(installationId, sessionId, nowMs, ttlMs) {
      const current = leases.get(installationId)
      if (current && current.expiresAtMs > nowMs) return false
      leases.set(installationId, { sessionId, expiresAtMs: nowMs + ttlMs })
      return true
    },

    async releaseSessionLease(installationId, sessionId) {
      const current = leases.get(installationId)
      if (current?.sessionId === sessionId) leases.delete(installationId)
    },

    async reserveQuota(input) {
      const reservedSeconds = Math.max(0, Math.trunc(input.maxSessionSeconds))
      const reservedCents = computeCents(reservedSeconds, input.centsPerMinute)
      const device = getOrCreateDaily(input.installationId, input.dayUtc)
      if (device.usedSeconds + device.reservedSeconds + reservedSeconds > input.maxDailyDeviceSeconds) {
        return { ok: false, reason: 'device_daily_limit' }
      }
      const global = getOrCreateGlobalDaily(input.dayUtc)
      if (global.usedSeconds + global.reservedSeconds + reservedSeconds > input.maxDailyGlobalSeconds) {
        return { ok: false, reason: 'global_daily_limit' }
      }
      const monthly = getOrCreateMonthly(input.monthUtc, input.provider)
      if (monthly.usedCents + monthly.reservedCents + reservedCents > input.monthlyCapCents) {
        return { ok: false, reason: 'monthly_budget_cap' }
      }
      device.reservedSeconds += reservedSeconds
      global.reservedSeconds += reservedSeconds
      monthly.reservedCents += reservedCents
      return { ok: true, reservedSeconds, reservedCents }
    },

    async settleQuota(input) {
      const usedSeconds = computeSecondsFromPcmBytes(input.receivedPcmBytes, input.sampleRate)
      const usedCents = computeCents(usedSeconds, input.centsPerMinute)
      const device = getOrCreateDaily(input.installationId, input.dayUtc)
      device.usedSeconds += usedSeconds
      device.reservedSeconds = Math.max(0, device.reservedSeconds - input.reservedSeconds)

      const global = getOrCreateGlobalDaily(input.dayUtc)
      global.usedSeconds += usedSeconds
      global.reservedSeconds = Math.max(0, global.reservedSeconds - input.reservedSeconds)

      const monthly = getOrCreateMonthly(input.monthUtc, input.provider)
      monthly.usedCents += usedCents
      monthly.reservedCents = Math.max(0, monthly.reservedCents - input.reservedCents)

      if (input.releaseLease !== false) {
        const current = leases.get(input.installationId)
        if (current?.sessionId === input.sessionId) leases.delete(input.installationId)
      }
      return { usedSeconds, usedCents }
    },

    disableInstallation(id, atMs) {
      const record = installationsById.get(id)
      if (record) record.disabledAtMs = atMs
    },

    seedMonthlyUsage(monthUtc, provider, usedCents, reservedCents = 0) {
      monthlyUsage.set(`${monthUtc}\u0000${provider}`, { usedCents, reservedCents })
    },

    getDailyUsage(installationId, dayUtc) {
      return { ...(dailyUsage.get(`${installationId}\u0000${dayUtc}`) ?? { usedSeconds: 0, reservedSeconds: 0 }) }
    },

    getGlobalDailyUsage(dayUtc) {
      return { ...(globalDailyUsage.get(dayUtc) ?? { usedSeconds: 0, reservedSeconds: 0 }) }
    },

    getMonthlyUsage(monthUtc, provider) {
      return { ...(monthlyUsage.get(`${monthUtc}\u0000${provider}`) ?? { usedCents: 0, reservedCents: 0 }) }
    },

    hasActiveLease(installationId) {
      return leases.has(installationId)
    },
  }
}
