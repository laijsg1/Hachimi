import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { TurnV2 } from '@hachimi/protocol'
import type { TurnProgress } from './turn-progress.ts'

export type BrokerBinding = Readonly<{
  runEpoch: string
  turnId: string
  executionGeneration: number
  connectionId: string
  connectedAccountId: string
  credentialVersion: number
  grantedTools: readonly string[]
}>

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function createBrokerGrants(live: (binding: BrokerBinding, task: TurnV2) => boolean, idleMs = 20 * 60_000) {
  if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 60 * 60_000) throw new Error('broker_idle_invalid')
  type Grant = {
    id: string; binding: BrokerBinding; task: TurnV2; signal: AbortSignal; progress: TurnProgress
    revoke: () => void; touch: () => void; phase: 'issued' | 'initialized' | 'ready'
  }
  const grants = new Map<string, Grant>()

  function valid(grant: Grant) {
    if (!grant.signal.aborted && live(grant.binding, grant.task)) return true
    grant.revoke()
    return false
  }

  return {
    issue(binding: BrokerBinding, task: TurnV2, progress: TurnProgress, parent: AbortSignal) {
      parent.throwIfAborted()
      if (!live(binding, task)) throw new Error('broker_grant_invalid')
      const token = randomBytes(32).toString('base64url')
      const key = digest(token)
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout>
      const revoke = () => {
        grants.delete(key)
        clearTimeout(timer)
        parent.removeEventListener('abort', revoke)
        controller.abort()
      }
      const touch = () => { timer.refresh() }
      timer = setTimeout(revoke, idleMs).unref()
      parent.addEventListener('abort', revoke, { once: true })
      grants.set(key, {
        id: randomUUID(),
        binding: Object.freeze({ ...binding, grantedTools: Object.freeze([...binding.grantedTools]) }),
        task: Object.freeze({ ...task }), signal: controller.signal, progress, revoke, touch, phase: 'issued',
      })
      return { token, revoke }
    },
    authenticate(authorization: string | undefined) {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/iu.exec(authorization ?? '')?.[1]
      const grant = token && grants.get(digest(token))
      if (!grant || !valid(grant)) return
      grant.touch()
      return grant
    },
    valid,
    revokeAll(accountId?: string) {
      for (const grant of grants.values()) if (!accountId || grant.binding.connectedAccountId === accountId) grant.revoke()
    },
  }
}

export type BrokerGrant = NonNullable<ReturnType<ReturnType<typeof createBrokerGrants>['authenticate']>>
