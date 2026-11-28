import { ambientResponseSchema, heartbeatStatusResponseSchema, routinesResponseSchema } from '@hachimi/protocol'

import type { AmbientGrantChange } from '@hachimi/protocol'
import type { RequestOptions } from './gateway-transport.ts'

export function automationApi(request: (path: string, options?: RequestOptions) => Promise<unknown>) {
  return {
    async ambient() { return ambientResponseSchema.parse(await request('ambient')) },
    async ambientGrant(id: string, body: AmbientGrantChange) {
      await request('ambient/sources/' + encodeURIComponent(id), { method: 'PATCH', body })
    },
    async approveWatch(id: string, resolvedPublicQuery: string) {
      await request('ambient/watches/' + encodeURIComponent(id), { method: 'POST', body: { resolvedPublicQuery } })
    },
    async dismissWatch(id: string) {
      await request('ambient/watches/' + encodeURIComponent(id), { method: 'DELETE' })
    },
    async routines() { return routinesResponseSchema.parse(await request('routines')).routines },
    async heartbeat() { return heartbeatStatusResponseSchema.parse(await request('heartbeat')) },
  }
}
