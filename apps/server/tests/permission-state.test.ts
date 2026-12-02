import fc from 'fast-check'
import { expect, it } from 'vitest'
import type { PermissionRequest } from '@hachimi/protocol'
import { cloneDatabase, createTemplateDatabase } from '../src/db/database.ts'
import { createPermissionWithOutbox, expireOverduePermissions, getPermission, resolvePermissionAtomic } from '../src/db/permissions.ts'
import { createSession, getSnapshot } from '../src/db/sessions.ts'
import { beginTurnWithUserMessage, completeTurnTransaction, interruptedReason, sweepStaleEpoch } from '../src/db/turns.ts'

const template = createTemplateDatabase()

it('matches expiry, cancellation, single-winner and restart transitions across generated operations', () => {
  const operation = fc.constantFrom('allow', 'reject', 'withdraw', 'advance', 'expire', 'stop', 'restart', 'stale', 'invalid')
  fc.assert(fc.property(fc.array(operation, { minLength: 1, maxLength: 45 }), (operations) => {
    using db = cloneDatabase(template)
    const session = createSession(db, '审批', 100)
    const started = beginTurnWithUserMessage(db, { sessionId: session.id, localId: 'one', text: '查阅', runEpoch: 'old', now: 100 })
    if (!started.turn) throw new Error('未创建任务')
    const turn = started.turn
    const permission: PermissionRequest = {
      id: 'approval', sessionId: session.id, turnId: turn.id, toolCallId: 'read',
      action: '访问网页', targetSummary: '外部网页',
      options: [{ kind: 'allow_once', optionId: 'exact-allow' }, { kind: 'reject_once', optionId: 'exact-reject' }],
      status: 'pending', createdAtMs: 100, expiresAtMs: 102, runEpoch: 'old',
    }
    expect(createPermissionWithOutbox(db, permission)).toEqual(permission)
    let now = 100
    let epoch = 'old'
    let status: PermissionRequest['status'] = 'pending'
    let executionStatus = 'running'
    let sideEffects = 0
    for (const action of operations) {
      if (action === 'advance') now++
      else if (action === 'expire') {
        expireOverduePermissions(db, now, epoch)
        if (status === 'pending' && now >= 102) status = 'expired'
      } else if (action === 'restart') {
        epoch = 'new'
        sweepStaleEpoch(db, epoch, now)
        if (status === 'pending') status = 'interrupted'
        if (executionStatus === 'running') executionStatus = 'interrupted'
      } else if (action === 'stop') {
        completeTurnTransaction(db, { turn, status: 'cancelled', now, reason: null })
        if (status === 'pending') status = now >= 102 ? 'expired' : 'cancelled'
        if (executionStatus === 'running') executionStatus = 'cancelled'
      } else {
        const selected = action === 'allow' ? 'exact-allow' : action === 'reject' ? 'exact-reject' : 'invalid'
        const result = resolvePermissionAtomic(db, permission.id,
          action === 'withdraw' ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: selected },
          now, action === 'stale' ? 'foreign' : epoch)
        const expected = status !== 'pending' || epoch !== 'old' || action === 'stale' ? 'stale'
          : now >= 102 ? 'expired' : action === 'invalid' ? 'invalid_option' : 'resolved'
        expect(result.result).toBe(expected)
        if (expected === 'resolved') {
          status = action === 'allow' ? 'approved' : action === 'reject' ? 'rejected' : 'cancelled'
          if (status === 'approved') sideEffects++
        }
      }
      expect(getPermission(db, permission.id)?.status).toBe(status)
      const snapshot = getSnapshot(db, session.id, now, epoch)
      expect(snapshot?.turn?.executionStatus).toBe(executionStatus)
      expect(snapshot?.pendingPermissions.map(({ id }) => id)).toEqual(status === 'pending' && now < 102 ? [permission.id] : [])
      if (executionStatus === 'interrupted') expect(snapshot?.turn?.reason).toBe(interruptedReason)
      expect(sideEffects).toBeLessThanOrEqual(1)
    }
  }), { numRuns: 140 })
}, 15000)
