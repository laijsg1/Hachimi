import type { AmbientGrantChange } from '@hachimi/protocol'
import { ambientGrantView, ambientGrants, changeAmbientGrant, getAmbientGrant, isChatAmbientGrant, reconcileAmbientSources } from '../db/ambient.ts'
import type { AmbientDatabase, AmbientGrant } from '../db/ambient.ts'
import { ambientWatches, approvalGrant, changeWatch, cleanWatchTitle, createAmbientWatch, resolveAmbientWatch, updateAmbientWatch } from '../db/ambient-watch.ts'
import { ambientConnectorPort } from './ambient-composio.ts'
import { planPublicSearch, publicEntityKind } from './ambient-query.ts'
import type { z } from 'zod'
import { WorkbenchError } from './workbench-error.ts'

type Search = { entityKind: z.infer<typeof publicEntityKind>; query: string }

export function ambientOnboarding(db: AmbientDatabase, list: Parameters<typeof ambientConnectorPort>[1],
  live: ReturnType<typeof ambientConnectorPort>['match'], now: () => number, activeHours: string, changed: () => void, publishInvites: () => boolean, allowPublic: (text: string) => boolean,
) {
  function reconcile() {
    const reconciled = reconcileAmbientSources(db, list().map(({ source }) => source), now())
    if (publishInvites() || reconciled) changed()
  }

  function publicSearch({ entityKind, query }: Search) {
    const plan = planPublicSearch(entityKind, query)
    if (!plan || !allowPublic(plan.entityId)) {
      throw new WorkbenchError(400, '关注查询须为可公开检索的主题、论文编号或公开仓库，且不能包含私有内容')
    }
    return plan
  }

  function validateTitle(title: string | undefined) {
    if (title !== undefined) {
      if (!cleanWatchTitle(title)) throw new WorkbenchError(400, '关注标题不能为空')
      if (!allowPublic(title)) throw new WorkbenchError(400, '关注标题不能包含私有内容')
    }
  }

  function staleWatch(): never {
    throw new WorkbenchError(409, '关注项目已变更，请刷新后重试')
  }

  function isLiveGrant(grant: AmbientGrant) {
    return isChatAmbientGrant(grant) || Boolean(live(grant))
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
    createWatch(sourceGrantId: string, title: string, search: Search) {
      reconcile()
      const grant = getAmbientGrant(db, sourceGrantId)
      if (!grant?.enabled || !isLiveGrant(grant)) throw new WorkbenchError(409, '关注来源需要已有且启用的感知授权')
      validateTitle(title)
      const result = createAmbientWatch(db, grant, { title, ...publicSearch(search) }, now())
      if (result.status === 'invalid') throw new WorkbenchError(400, '关注标题不能为空')
      if (result.status === 'stale') return staleWatch()
      if (result.status === 'limit') throw new WorkbenchError(409, '关注项目已达上限，请先取消不需要的关注项目')
      changed()
      return result.watch
    },
    updateWatch(id: string, changes: { title?: string; search?: Search }) {
      reconcile()
      const time = now()
      const grant = approvalGrant(db, id, time)
      if (!grant || !isLiveGrant(grant)) return staleWatch()
      validateTitle(changes.title)
      const result = updateAmbientWatch(db, id, time, changes.title, changes.search && publicSearch(changes.search))
      if (result.status === 'invalid') throw new WorkbenchError(400, '关注标题不能为空')
      if (result.status !== 'updated') return staleWatch()
      changed()
      return result.watch
    },
    grant(id: string, change: AmbientGrantChange) {
      reconcile()
      const grant = getAmbientGrant(db, id)
      if (!grant) throw new WorkbenchError(404, '找不到感知授权')
      const source = live(grant)?.source
      if ((!isChatAmbientGrant(grant) && !source) || !changeAmbientGrant(db, id, change, now(), source)) {
        throw new WorkbenchError(409, '感知授权已变更，请刷新后重试')
      }
      publishInvites()
      changed()
    },
    watch(id: string, query?: string, reason?: 'dismiss' | 'resolve') {
      reconcile()
      const time = now()
      if (query === undefined && reason === 'resolve') {
        if (!resolveAmbientWatch(db, id, time)) return staleWatch()
        changed()
        return
      }
      const grant = query === undefined ? undefined : approvalGrant(db, id, time)
      if ((query !== undefined && (!grant || !isLiveGrant(grant))) || !changeWatch(db, id, time, query)) {
        return staleWatch()
      }
      changed()
    },
  }
}
