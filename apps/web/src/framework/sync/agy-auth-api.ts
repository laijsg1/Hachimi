import {
  agyAuthCancelRequestSchema, agyAuthCompleteRequestSchema, agyAuthLogoutRequestSchema,
  agyAuthStartRequestSchema, agyAuthStartResponseSchema, agyAuthStatusResponseSchema,
} from '@hachimi/protocol'
import type { AgyAuthMode } from '@hachimi/protocol'
import { t } from '../i18n/index.ts'
import type { ScopedConnection } from '../storage.ts'
import { connectionRequest } from './gateway-transport.ts'

export type AgyAuthStatus = ReturnType<typeof agyAuthStatusResponseSchema.parse>

const authTimeoutMs = 20_000

export function createAgyAuthApi(connection: ScopedConnection, signal?: AbortSignal) {
  const request = connectionRequest(connection, signal)
  async function command(action: string, body: object, timeoutMs?: number) {
    const result = await request('agy/auth/' + action, { method: 'POST', body, timeoutMs })
    if (result !== undefined) throw new Error(t('errors.invalidAuthResult'))
  }

  return {
    async status() {
      return agyAuthStatusResponseSchema.parse(await request('agy/auth/status', { timeoutMs: authTimeoutMs }))
    },
    async startLogin(mode: AgyAuthMode) {
      return agyAuthStartResponseSchema.parse(await request('agy/auth/login/start', {
        method: 'POST', body: agyAuthStartRequestSchema.parse({ mode }), timeoutMs: authTimeoutMs,
      }))
    },
    async completeLogin(attemptId: string, code: string) {
      return agyAuthStartResponseSchema.parse(await request('agy/auth/login/complete', {
        method: 'POST', body: agyAuthCompleteRequestSchema.parse({ attemptId, code }),
      }))
    },
    cancelLogin: (attemptId: string) => command('login/cancel', agyAuthCancelRequestSchema.parse({ attemptId })),
    logout: () => command('logout', agyAuthLogoutRequestSchema.parse({}), authTimeoutMs),
  }
}
