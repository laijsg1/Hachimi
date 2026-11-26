import {
  heartbeatStatusResponseSchema, routinePreviewResponseSchema, routineRunSchema, routineSchema, routinesResponseSchema,
} from '@hachimi/protocol'
import type { CreateRoutine, HeartbeatPatchRequest, RoutinePreviewRequest, RunNowRequest, UpdateRoutine } from '@hachimi/protocol'

export function automationApi(request: (path: string, options?: { method?: string; body?: object }) => Promise<unknown>) {
  const routinePath = (id: string) => 'routines/' + encodeURIComponent(id)
  return {
    async routines() { return routinesResponseSchema.parse(await request('routines')).routines },
    async create(body: CreateRoutine) {
      return routineSchema.parse(await request('routines', { method: 'POST', body }))
    },
    async update(id: string, body: UpdateRoutine) {
      return routineSchema.parse(await request(routinePath(id), { method: 'PATCH', body }))
    },
    async remove(id: string) {
      await request(routinePath(id), { method: 'DELETE' })
    },
    async runNow(id: string, body: RunNowRequest) {
      return routineRunSchema.parse(await request(routinePath(id) + '/run-now', { method: 'POST', body }))
    },
    async preview(body: RoutinePreviewRequest) {
      return routinePreviewResponseSchema.parse(await request('routines/preview', { method: 'POST', body }))
    },
    async heartbeat() { return heartbeatStatusResponseSchema.parse(await request('heartbeat')) },
    async patchHeartbeat(body: HeartbeatPatchRequest) {
      return heartbeatStatusResponseSchema.parse(await request('heartbeat', { method: 'PATCH', body }))
    },
  }
}
