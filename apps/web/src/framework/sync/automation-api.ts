import { ambientResponseSchema, heartbeatStatusResponseSchema, routinesResponseSchema } from '@hachimi/protocol'

import type { AmbientGrantChange } from '@hachimi/protocol'
import type { RequestOptions } from './gateway-transport.ts'

export function automationApi(request: (path: string, options?: RequestOptions) => Promise<unknown>) {
  const entry = (kind: 'reminders' | 'routines', id: string) => kind + '/' + encodeURIComponent(id)
  return {
    async ambient() { return ambientResponseSchema.parse(await request('ambient?v=2')) },
    async ambientGrant(id: string, body: AmbientGrantChange) {
      await request('ambient/sources/' + encodeURIComponent(id), { method: 'PATCH', body })
    },
    async approveWatch(id: string, resolvedPublicQuery: string) {
      await request('ambient/watches/' + encodeURIComponent(id), { method: 'POST', body: { resolvedPublicQuery } })
    },
    async dismissWatch(id: string) {
      await request('ambient/watches/' + encodeURIComponent(id), { method: 'DELETE' })
    },
    async setEnabled(kind: 'reminders' | 'routines', id: string, enabled: boolean) {
      await request(entry(kind, id), { method: 'PATCH', body: { enabled } })
    },
    async remove(kind: 'reminders' | 'routines', id: string) {
      await request(entry(kind, id), { method: 'DELETE' })
    },
    async runNow(kind: 'reminders' | 'routines', id: string, idempotencyKey: string) {
      await request(entry(kind, id) + '/run-now', { method: 'POST', body: { idempotencyKey } })
    },
    async routines() { return routinesResponseSchema.parse(await request('routines')).routines },
    async heartbeat() { return heartbeatStatusResponseSchema.parse(await request('heartbeat')) },
    async setHeartbeatEnabled(userEnabled: boolean) {
      return heartbeatStatusResponseSchema.parse(await request('heartbeat', { method: 'PATCH', body: { userEnabled } }))
    },
  }
}
