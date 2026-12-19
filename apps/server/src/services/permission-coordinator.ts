import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import type { PermissionDecision, PermissionRequest, Turn } from '@hachimi/protocol'
import {
  createPermissionWithOutbox, expireOverduePermissions, getPermission, resolvePermissionAtomic,
} from '../db/permissions.ts'
import type { openDatabase } from '../db/database.ts'
import type { GatewayEvents } from './gateway-events.ts'
import type { GatewayGate } from './gateway-gates.ts'
import type { TurnProgress } from './turn-progress.ts'

type Db = ReturnType<typeof openDatabase>
type Pending = {
  permission: PermissionRequest
  settle: (decision: PermissionDecision) => void
  signal: AbortSignal
  beforeAllow?: () => boolean
}

const cancelled = { outcome: 'cancelled' } as const

export function createPermissionCoordinator(
  db: Db, runEpoch: string, events: GatewayEvents, gate: GatewayGate, shutdown: AbortSignal, lifetimeMs: number, wakeOutbox: () => void, onPublish?: (permission: PermissionRequest) => void, now: () => number = Date.now,
) {
  const waiting = new Map<string, Pending>()
  let timer: ReturnType<typeof setTimeout> | undefined

  function scheduleExpiry() {
    clearTimeout(timer)
    let next = Infinity
    for (const { permission } of waiting.values()) {
      if (permission.status === 'pending') next = Math.min(next, permission.expiresAtMs)
    }
    if (Number.isFinite(next)) timer = setTimeout(expire, Math.max(0, next - now())).unref()
  }

  function publish(permission: PermissionRequest) {
    events.persistent({ type: 'permission.updated', permission })
    onPublish?.(permission)
  }

  function expire() {
    for (const permission of expireOverduePermissions(db, now(), runEpoch)) {
      waiting.get(permission.id)?.settle(cancelled)
      publish(permission)
    }
    scheduleExpiry()
  }

  return {
    async request(turn: Turn, toolCallId: string, presentation: Pick<PermissionRequest, 'action' | 'targetSummary' | 'options'>,
      signal: AbortSignal, progress: TurnProgress, options?: { lifetimeMs?: number; beforeAllow?: () => boolean; extend?: (id: string) => void },
    ): Promise<PermissionDecision> {
      if (signal.aborted || !toolCallId) return cancelled
      const createdAtMs = now()
      const permission = createPermissionWithOutbox(db, {
        id: randomUUID(), sessionId: turn.sessionId, turnId: turn.id, toolCallId,
        ...presentation, status: 'pending', createdAtMs, expiresAtMs: createdAtMs + (options?.lifetimeMs ?? lifetimeMs), runEpoch,
      }, options?.extend)
      if (!permission) return cancelled
      wakeOutbox()
      const result = Promise.withResolvers<PermissionDecision>()
      const pending = { permission, settle: result.resolve, signal, beforeAllow: options?.beforeAllow }
      const abort = addAbortListener(signal, () => {
        if (pending.permission.status === 'pending' && !shutdown.aborted) {
          const resolution = resolvePermissionAtomic(db, permission.id, cancelled, now(), runEpoch)
          if (resolution.result === 'resolved') publish(resolution.permission)
          if (resolution.result === 'expired') expire()
        }
        result.resolve(cancelled)
      })
      waiting.set(permission.id, pending)
      scheduleExpiry()
      publish(permission)
      progress.awaitPermission(permission.id)
      let approved = false
      try {
        const decision = await result.promise
        if (decision.outcome === 'selected') {
          const selected = presentation.options.find((option) => option.optionId === decision.optionId)
          approved = Boolean(selected && (selected.kind === 'allow_once' || selected.kind === 'allow_always'))
        }
        return decision
      } finally {
        abort[Symbol.dispose]()
        waiting.delete(permission.id)
        scheduleExpiry()
        progress.settlePermission(permission.id, approved)
      }
    },
    async resolve(id: string, decision: PermissionDecision) {
      const pending = waiting.get(id)
      if (!pending || pending.signal.aborted) {
        const row = getPermission(db, id)
        if (row?.status === 'expired') return { result: 'expired' } as const
        return { result: row ? 'stale' : 'missing' } as const
      }
      await gate('decision_before_db', shutdown)
      if (pending.signal.aborted || waiting.get(id) !== pending) {
        const row = getPermission(db, id)
        return { result: row?.status === 'expired' ? 'expired' : 'stale' } as const
      }
      const resolution = resolvePermissionAtomic(db, id, decision, now(), runEpoch)
      if (resolution.result === 'expired') expire()
      if (resolution.result !== 'resolved') return resolution
      pending.permission = resolution.permission
      scheduleExpiry()
      publish(resolution.permission)
      await gate('decision_before_acp', shutdown)
      if (!pending.signal.aborted) {
        const allowed = resolution.permission.status !== 'approved' || (pending.beforeAllow?.() ?? true)
        pending.settle(allowed ? decision : cancelled)
      }
      return resolution
    },
    publish,
    close() {
      clearTimeout(timer)
      for (const pending of waiting.values()) pending.settle(cancelled)
    },
  }
}

export type PermissionCoordinator = ReturnType<typeof createPermissionCoordinator>
