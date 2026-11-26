import type { openDatabase } from '../db/database.ts'
import { createRoutineScheduler, RoutineScheduleError } from '../proactive/routines.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { createPrimaryOrchestrator } from './primary-orchestrator.ts'
import { WorkbenchError } from './workbench-error.ts'

export function routineService(db: ReturnType<typeof openDatabase>, sessionId: string, runEpoch: string,
  events: GatewayEvents, primary: ReturnType<typeof createPrimaryOrchestrator>,
) {
  function changed(routineId: string) {
    events.persistent({ type: 'routine.updated', routineId })
  }

  const scheduler = createRoutineScheduler(db, sessionId, runEpoch, {
    changed,
    admitted({ task, run }) {
      if (task) primary.publishRoutine(task)
      else changed(run.routineId)
    },
  })

  function checked<Result>(action: () => Result) {
    try { return action() }
    catch (error) {
      if (error instanceof RoutineScheduleError) throw new WorkbenchError(400, error.message)
      throw error
    }
  }

  return {
    ...scheduler,
    create: (input: Parameters<typeof scheduler.create>[0]) => checked(() => scheduler.create(input)),
    update: (...args: Parameters<typeof scheduler.update>) => checked(() => scheduler.update(...args)),
    preview: (input: Parameters<typeof scheduler.preview>[0]) => checked(() => scheduler.preview(input)),
  }
}
