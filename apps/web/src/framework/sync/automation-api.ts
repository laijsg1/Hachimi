import { heartbeatStatusResponseSchema, routinesResponseSchema } from '@hachimi/protocol'

export function automationApi(request: (path: string) => Promise<unknown>) {
  return {
    async routines() { return routinesResponseSchema.parse(await request('routines')).routines },
    async heartbeat() { return heartbeatStatusResponseSchema.parse(await request('heartbeat')) },
  }
}
