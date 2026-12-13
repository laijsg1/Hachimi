export type AuthenticateResult =
  | { status: 'ok'; id: string }
  | { status: 'disabled' }
  | { status: 'not_found' }

export type QuotaRejectReason = 'device_daily_limit' | 'global_daily_limit'

export type ConsumeQuotaInput = {
  installationId: string
  dayUtc: string
  maxDailyDevicePushes: number
  maxDailyGlobalPushes: number
}

export type ConsumeQuotaResult =
  | { ok: true }
  | { ok: false; reason: QuotaRejectReason }

export type PushStore = {
  insertInstallation(id: string, tokenHash: string, nowMs: number): Promise<void>
  authenticate(tokenHash: string, nowMs: number): Promise<AuthenticateResult>
  consumePushQuota(input: ConsumeQuotaInput): Promise<ConsumeQuotaResult>
}

export class StoreUnavailableError extends Error {}
