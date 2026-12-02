import type { TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { commitWorkerHandback } from '../db/worker-handbacks.ts'
import type { HandbackInput } from '../db/worker-handbacks.ts'
import type { PermissionCoordinator } from './permission-coordinator.ts'

export function settleWorkerHandback(
  db: ReturnType<typeof openDatabase>,
  task: TurnV2,
  handback: HandbackInput,
  epoch: string,
  hooks: {
    permissions: PermissionCoordinator
    publish: (task: TurnV2) => void
    wakeOutbox: () => void
  },
) {
  const committed = commitWorkerHandback(db, task, handback, Date.now(), epoch)
  if (!committed) return false
  for (const permission of committed.permissions) hooks.permissions.publish(permission)
  hooks.publish(committed.cancelledTask)
  hooks.publish(committed.routerTurn)
  hooks.wakeOutbox()
  return true
}
