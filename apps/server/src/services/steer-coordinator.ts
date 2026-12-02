import { beginCancellation, settleCancellation } from '../db/steering.ts'
import type { TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'

export type CancellationResult = NonNullable<ReturnType<typeof settleCancellation>>

export function createSteerCoordinator(ctx: {
  db: ReturnType<typeof openDatabase>
  sessionId: string
  epoch: string
  permissions: PermissionCoordinator
  publish: (task: TurnV2) => void
  settled: (result: CancellationResult) => void
}) {
  const active = new Map<string, AbortController>()
  function apply(result: NonNullable<ReturnType<typeof beginCancellation>>) {
    for (const permission of result.permissions) ctx.permissions.publish(permission)
    ctx.publish(result.task)
    active.get(result.task.id)?.abort(result.task.reason ? 'watchdog' : 'user_cancel')
    if (result.queued) {
      const settled = settleCancellation(ctx.db, result.task, Date.now(), ctx.epoch, true)
      if (settled) ctx.settled(settled)
    }
    return result.task
  }

  return {
    track(task: TurnV2, controller: AbortController) { active.set(task.id, controller) },
    release(task: TurnV2) { active.delete(task.id) },
    stop(id: string, generation: number, instruction?: string, watchdogReason?: string, sessionId = ctx.sessionId) {
      const result = beginCancellation(ctx.db, sessionId, id, generation, Date.now(), instruction, watchdogReason)
      return result && apply(result)
    },
    apply,
    finish(task: TurnV2, drained: boolean, proof?: Parameters<typeof settleCancellation>[5]) {
      const result = settleCancellation(ctx.db, task, Date.now(), ctx.epoch, drained, proof)
      if (result) ctx.settled(result)
    },
  }
}
