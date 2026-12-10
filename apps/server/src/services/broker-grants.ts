import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { DesktopTransport, TurnV2 } from '@hachimi/protocol'
import type { RecallBoundary } from '../db/context-recall.ts'
import type { PendingDesktopTakeover } from '../db/desktop-takeover.ts'
import type { DesktopControlClient } from './desktop-control-client.ts'
import type { DesktopToolManifest } from './broker-desktop-manifest.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { WorkbenchTools } from './workbench-tools.ts'
import type { HandbackContext } from './broker-handback.ts'
import type { TurnProgress } from './turn-progress.ts'

type TurnBinding = Readonly<{
  runEpoch: string
  turnId: string
  executionGeneration: number
}>

type ConnectorBinding = TurnBinding & Readonly<{
  connectionId: string
  connectedAccountId: string
  credentialVersion: number
  grantedTools: readonly string[]
}>

export type DesktopBinding = TurnBinding & Readonly<{
  scopeId?: string
  takeoverScopeId?: string
  grantGen?: number
  transport?: DesktopTransport
  strictVaultTransaction?: boolean
  control?: DesktopControlClient
  desktopTools: DesktopToolManifest
  acquire: () => 'acquired' | 'manual' | 'busy'
  session: (signal: AbortSignal) => ReturnType<DesktopMcpBridge['openSession']>
  onTakeoverRequested?: (req: PendingDesktopTakeover) => void
  onTakeoverCleared?: () => void
}>

export type WorkbenchBinding = TurnBinding & Readonly<{ tools: WorkbenchTools }>
export type HandbackBinding = TurnBinding & Readonly<{ handback: true; context: HandbackContext }>

type RecallBinding = TurnBinding & Readonly<RecallBoundary & { recall: true }>
export type BrokerBinding = ConnectorBinding | DesktopBinding | WorkbenchBinding | RecallBinding | HandbackBinding | (TurnBinding & { memory: true })

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function createBrokerGrants(live: (binding: BrokerBinding, task: TurnV2) => boolean, idleMs = 20 * 60_000) {
  if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 60 * 60_000) throw new Error('broker_idle_invalid')
  type Grant = {
    id: string; binding: BrokerBinding; task: TurnV2; signal: AbortSignal; progress: TurnProgress; onExternalCall: () => void
    revoke: () => void; touch: () => void; phase: 'issued' | 'initialized' | 'ready'
  }
  const grants = new Map<string, Grant>()
  const running = new WeakMap<Grant, Set<Promise<unknown>>>()

  function valid(grant: Grant) {
    if (!grant.signal.aborted && live(grant.binding, grant.task)) return true
    grant.revoke()
    return false
  }

  return {
    issue(binding: BrokerBinding, task: TurnV2, progress: TurnProgress, parent: AbortSignal, onExternalCall = () => {}) {
      parent.throwIfAborted()
      if (!live(binding, task)) throw new Error('broker_grant_invalid')
      const token = randomBytes(32).toString('base64url')
      const key = digest(token)
      const controller = new AbortController()
      const revoke = () => {
        grants.delete(key)
        clearTimeout(timer)
        parent.removeEventListener('abort', revoke)
        controller.abort()
      }
      const touch = () => { timer.refresh() }
      const onIdle = () => {
        if ('tools' in binding && progress.hasPendingPermission()) {
          timer.refresh()
          return
        }
        revoke()
      }
      const timer = setTimeout(onIdle, idleMs).unref()
      parent.addEventListener('abort', revoke, { once: true })
      const dispatching = new Set<Promise<unknown>>()
      const grant: Grant = {
        id: randomUUID(),
        binding: Object.freeze('grantedTools' in binding
          ? { ...binding, grantedTools: Object.freeze([...binding.grantedTools]) } : { ...binding }),
        task: Object.freeze({ ...task }), signal: controller.signal, progress, onExternalCall, revoke, touch, phase: 'issued',
      }
      running.set(grant, dispatching)
      grants.set(key, grant)
      return { grant, token, revoke, signal: controller.signal,
        async drain() { await Promise.allSettled(dispatching) },
      }
    },
    authenticate(authorization: string | undefined) {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/iu.exec(authorization ?? '')?.[1]
      const grant = token && grants.get(digest(token))
      if (!grant || !valid(grant)) return
      grant.touch()
      return grant
    },
    valid,
    async track<T>(grant: Grant, result: Promise<T>) {
      const dispatching = running.get(grant)
      dispatching?.add(result)
      try { return await result }
      finally { dispatching?.delete(result) }
    },
    revokeAll(accountId?: string) {
      for (const grant of grants.values()) if (!accountId || ('connectedAccountId' in grant.binding && grant.binding.connectedAccountId === accountId)) grant.revoke()
    },
    revokeAccountTools(accountId: string, affectedTools: ReadonlySet<string>) {
      if (!affectedTools.size) return
      for (const grant of grants.values()) {
        if ('connectedAccountId' in grant.binding && grant.binding.connectedAccountId === accountId
          && grant.binding.grantedTools.some((name) => affectedTools.has(name))) {
          grant.revoke()
        }
      }
    },
    revokeTurnGrants(turnId: string, exceptGrantId?: string) {
      for (const grant of grants.values()) if (grant.binding.turnId === turnId && grant.id !== exceptGrantId) grant.revoke()
    },
  }
}

export type BrokerGrant = NonNullable<ReturnType<ReturnType<typeof createBrokerGrants>['authenticate']>>
