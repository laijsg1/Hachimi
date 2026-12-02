import type { PrimaryMessageRequest } from '@hachimi/protocol'
import { admitPrimaryMessage } from '../../src/db/primary-admission.ts'
import { claimTask } from '../../src/db/primary-tasks.ts'
import { commitRouterMutation, finishRouterDecision } from '../../src/db/router-decisions.ts'

export function admitWorkerFixture(db: Parameters<typeof admitPrimaryMessage>[0], owner: string,
  request: PrimaryMessageRequest, options: Parameters<typeof admitPrimaryMessage>[3]) {
  const result = admitPrimaryMessage(db, owner, request, { ...options, deterministic: true })
  if (result.result !== 'created' || result.worker) return result
  const { now, runEpoch } = options
  const task = claimTask(db, owner, 'router', runEpoch, now)
  if (!task || task.id !== result.turn.id) throw new Error('Expected queued fixture Router')
  const mutation = commitRouterMutation(db, task, {
    action: 'dispatch_worker', callId: 'fixture-dispatch', opening: '',
    input: { dispatchKey: 'fixture-dispatch', title: '后台任务', instruction: request.text ?? '', attachmentIds: request.attachmentIds },
  }, now)
  const done = finishRouterDecision(db, task, now, { status: 'completed', fallback: false, timedOut: false, text: '' })
  if (!mutation?.worker || !done?.settlement) throw new Error('Expected fixture Worker')
  return { ...result, turn: done.settlement.task, worker: mutation.worker, receipt: mutation.receipt }
}
