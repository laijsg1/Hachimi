import type { TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { beginRouterVerification } from '../db/router-checks.ts'
import { finishRouterVerification } from '../db/router-verification-commit.ts'
import { verifyRouterIntent } from './router-intent-guard.ts'
import type { RouterIntentDecision, RouterIntentVerifier } from './router-intent-guard.ts'

export async function runRouterVerification(db: ReturnType<typeof openDatabase>, task: TurnV2, signal: AbortSignal,
  released: boolean, fallback: boolean, verifier: RouterIntentVerifier | undefined) {
  if (signal.aborted) return
  if (!released) return finishRouterVerification(db, task, Date.now(), { decision: { outcome: 'failed' }, fallback: false })
  const job = beginRouterVerification(db, task, Date.now())
  if (!job) return
  const budget = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, job.deadline - Date.now()))])
  const decision: RouterIntentDecision = job.input ? await verifyRouterIntent(job.input, budget, verifier, {
    role: 'micro', origin: 'router_intent', productSessionId: task.sessionId, turnId: task.id, turnGeneration: task.generation,
  }) : { outcome: 'failed' }
  if (signal.aborted) return
  return finishRouterVerification(db, task, Date.now(), { decision, lease: job.lease, fallback })
}
