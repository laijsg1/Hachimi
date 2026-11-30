import type { AmbientGrantChange } from '@hachimi/protocol'
import { ambientGrantView, ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../db/ambient.ts'
import type { AmbientDatabase } from '../db/ambient.ts'
import { ambientWatches, approvalGrant, changeWatch } from '../db/ambient-watch.ts'
import { ambientConnectorPort } from './ambient-composio.ts'
import { WorkbenchError } from './workbench-error.ts'

export function ambientOnboarding(db: AmbientDatabase, list: Parameters<typeof ambientConnectorPort>[1],
  live: ReturnType<typeof ambientConnectorPort>['match'], now: () => number, activeHours: string, changed: () => void, publishInvites: () => boolean,
) {
  function reconcile() {
    const reconciled = reconcileAmbientSources(db, list().map(({ source }) => source), now())
    if (publishInvites() || reconciled) changed()
  }

  return {
    reconcile,
    list() {
      reconcile()
      const grants = ambientGrants(db).map((grant) => {
        const scope = live(grant)?.source.narrower?.scope
        return { ...ambientGrantView(grant), canRestrict: Boolean(scope && scope !== grant.scope) }
      })
      return { grants, watches: ambientWatches(db, now()), activeHours }
    },
    grant(id: string, change: AmbientGrantChange) {
      reconcile()
      const grant = getAmbientGrant(db, id)
      if (!grant) throw new WorkbenchError(404, '找不到感知授权')
      const source = live(grant)?.source
      if (!source || !changeAmbientGrant(db, id, change, now(), source)) throw new WorkbenchError(409, '感知授权已变更，请刷新后重试')
      publishInvites()
      changed()
    },
    watch(id: string, query?: string) {
      reconcile()
      const time = now()
      const grant = query === undefined ? undefined : approvalGrant(db, id, time)
      if ((query !== undefined && (!grant || !live(grant))) || !changeWatch(db, id, time, query)) {
        throw new WorkbenchError(409, '关注项目已变更，请刷新后重试')
      }
      changed()
    },
  }
}
