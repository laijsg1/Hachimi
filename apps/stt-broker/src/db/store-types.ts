export type ProviderName = 'openai' | 'gemini'

export type QuotaRejectReason = 'device_daily_limit' | 'global_daily_limit' | 'monthly_budget_cap'

export type Installation = {
  id: string
}

export type ReserveQuotaInput = {
  installationId: string
  provider: ProviderName
  dayUtc: string
  monthUtc: string
  maxSessionSeconds: number
  maxDailyDeviceSeconds: number
  maxDailyGlobalSeconds: number
  monthlyCapCents: number
  centsPerMinute: number
}

export type ReserveQuotaResult =
  | { ok: true; reservedSeconds: number; reservedCents: number }
  | { ok: false; reason: QuotaRejectReason }

export type SettleQuotaInput = {
  installationId: string
  sessionId: string
  provider: ProviderName
  dayUtc: string
  monthUtc: string
  reservedSeconds: number
  reservedCents: number
  receivedPcmBytes: number
  sampleRate: number
  centsPerMinute: number
  releaseLease?: boolean
}

export type SettleQuotaResult = {
  usedSeconds: number
  usedCents: number
}

export type SttStore = {
  insertInstallation(id: string, tokenHash: string, nowMs: number): Promise<void>
  authenticate(tokenHash: string, nowMs: number): Promise<Installation | undefined>
  acquireSessionLease(installationId: string, sessionId: string, nowMs: number, ttlMs: number): Promise<boolean>
  releaseSessionLease(installationId: string, sessionId: string): Promise<void>
  reserveQuota(input: ReserveQuotaInput): Promise<ReserveQuotaResult>
  settleQuota(input: SettleQuotaInput): Promise<SettleQuotaResult>
}

export class StoreUnavailableError extends Error {}

export function computeCents(seconds: number, centsPerMinute: number): number {
  if (seconds <= 0 || centsPerMinute <= 0) return 0
  return Math.ceil((seconds * centsPerMinute) / 60)
}

export function computeSecondsFromPcmBytes(bytes: number, sampleRate: number): number {
  if (bytes <= 0 || sampleRate <= 0) return 0
  return Math.ceil(bytes / (sampleRate * 2))
}
