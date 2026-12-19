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

export type TurnScopeMatch = Readonly<{
  runEpoch: string
  turnId: string
  executionGeneration: number
}>

type TurnBinding = Readonly<{
  runEpoch: string
  turnId: string
  executionGeneration: number
}>

export type ConnectorToolGrantInput = Readonly<{
  name: string
  access: 'read' | 'write' | 'vault'
  contractHash: string
}>

export type ConnectorToolGrantEntry = {
  generation: number
  access: 'read' | 'write' | 'vault'
  contractHash: string
  pendingApprovals: Set<AbortController>
}

type ConnectorBinding = TurnBinding & Readonly<{
  connectionId: string
  connectedAccountId: string
  credentialVersion: number
  grantedTools: readonly string[]
  initialToolEntries?: readonly ConnectorToolGrantInput[]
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

type RecallBinding = TurnBinding & Readonly<RecallBoundary & { recall: true; mode?: 'cached' | 'stateless' }>
export type BrokerBinding = ConnectorBinding | DesktopBinding | WorkbenchBinding | RecallBinding | HandbackBinding | (TurnBinding & { memory: true })

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export function createBrokerGrants(
  live: (binding: BrokerBinding, task: TurnV2) => boolean,
  idleMs = 20 * 60_000,
  drainTimeoutMs = 10_000,
) {
  if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 60 * 60_000) throw new Error('broker_idle_invalid')
  if (!Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs < 1 || drainTimeoutMs > 60 * 60_000) {
    throw new Error('broker_drain_timeout_invalid')
  }
  type Grant = {
    id: string; binding: BrokerBinding; task: TurnV2; signal: AbortSignal; progress: TurnProgress; onExternalCall: () => void
    revoke: () => void; touch: () => void; phase: 'issued' | 'initialized' | 'ready'
  }
  const grants = new Map<string, Grant>()
  const running = new WeakMap<Grant, Set<Promise<unknown>>>()
  const connectorStates = new WeakMap<Grant, { tools: Map<string, ConnectorToolGrantEntry>; nextGen: number }>()

  function sameTurn(binding: TurnBinding, target?: TurnScopeMatch) {
    return Boolean(
      target
      && binding.turnId === target.turnId
      && binding.runEpoch === target.runEpoch
      && binding.executionGeneration === target.executionGeneration,
    )
  }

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
        const state = connectorStates.get(grant)
        if (state) {
          for (const entry of state.tools.values()) {
            for (const pending of entry.pendingApprovals) pending.abort()
            entry.pendingApprovals.clear()
          }
          state.tools.clear()
        }
        controller.abort()
      }
      const touch = () => { timer.refresh() }
      const onIdle = () => {
        if ('tools' in binding && (progress.hasPendingPermission() || (
          progress.hasActiveBrokerExecution() && Date.now() < (progress.brokerExecutionDeadline(60 * 60_000) ?? 0)
        ))) {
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
      if ('connectedAccountId' in binding) {
        const entries = new Map<string, ConnectorToolGrantEntry>()
        if (binding.initialToolEntries) {
          for (const item of binding.initialToolEntries) {
            entries.set(item.name, {
              generation: 1,
              access: item.access,
              contractHash: item.contractHash,
              pendingApprovals: new Set(),
            })
          }
        } else {
          for (const name of binding.grantedTools) {
            entries.set(name, {
              generation: 1,
              access: 'write',
              contractHash: '',
              pendingApprovals: new Set(),
            })
          }
        }
        connectorStates.set(grant, { tools: entries, nextGen: 2 })
      }
      running.set(grant, dispatching)
      grants.set(key, grant)
      let drainTimedOut = false
      let draining: Promise<boolean> | undefined
      function settled(): Promise<void> {
        return dispatching.size === 0 ? Promise.resolve() : Promise.allSettled([...dispatching]).then(() => undefined)
      }
      function drain(): Promise<boolean> {
        if (drainTimedOut) return Promise.resolve(false)
        if (draining) return draining
        if (dispatching.size === 0) return Promise.resolve(true)
        const pending = [...dispatching]
        let drainTimer: ReturnType<typeof setTimeout> | undefined
        const run = Promise.race([
          Promise.allSettled(pending).then(() => true),
          new Promise<boolean>((resolve) => {
            drainTimer = setTimeout(() => {
              drainTimedOut = true
              resolve(false)
            }, drainTimeoutMs).unref()
          }),
        ]).finally(() => {
          clearTimeout(drainTimer)
          if (draining === run) draining = undefined
        })
        draining = run
        return run
      }
      return { grant, token, revoke, signal: controller.signal, drain, settled }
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
    connectorToolEntry(grant: Grant, toolName: string) {
      if (!valid(grant)) return undefined
      const entry = connectorStates.get(grant)?.tools.get(toolName)
      return entry
    },
    connectorToolNames(grant: Grant) {
      if (!valid(grant)) return [] as readonly string[]
      const state = connectorStates.get(grant)
      return state ? [...state.tools.keys()] : []
    },
    registerPendingToolApproval(grant: Grant, toolName: string) {
      const entry = connectorStates.get(grant)?.tools.get(toolName)
      if (!entry) return undefined
      const controller = new AbortController()
      entry.pendingApprovals.add(controller)
      return {
        snapshot: { generation: entry.generation, access: entry.access, contractHash: entry.contractHash },
        signal: controller.signal,
        release() {
          entry.pendingApprovals.delete(controller)
        },
      }
    },
    revokeAll(accountId?: string) {
      for (const grant of grants.values()) if (!accountId || ('connectedAccountId' in grant.binding && grant.binding.connectedAccountId === accountId)) grant.revoke()
    },
    revokeAccountTools(accountId: string, affectedTools: ReadonlySet<string>) {
      if (!affectedTools.size) return
      for (const grant of [...grants.values()]) {
        if (!('connectedAccountId' in grant.binding) || grant.binding.connectedAccountId !== accountId) continue
        const state = connectorStates.get(grant)
        if (!state) {
          grant.revoke()
          continue
        }
        for (const name of affectedTools) {
          const entry = state.tools.get(name)
          if (!entry) continue
          state.tools.delete(name)
          state.nextGen += 1
          for (const pending of entry.pendingApprovals) pending.abort()
          entry.pendingApprovals.clear()
        }
        if (state.tools.size === 0) grant.revoke()
      }
    },
    reconcileConnectorPublish(
      accountId: string,
      nextCatalog: ReadonlyMap<string, { access: 'read' | 'write' | 'vault'; contractHash: string }>,
      options?: { expandForTurn?: TurnScopeMatch; expandedTools?: ReadonlySet<string> },
    ) {
      const expandedTools: string[] = []
      const allowExpandTool = (name: string, isInitiator: boolean) =>
        isInitiator && (!options?.expandedTools || options.expandedTools.has(name))
      for (const grant of [...grants.values()]) {
        if (!('connectedAccountId' in grant.binding) || grant.binding.connectedAccountId !== accountId) continue
        const state = connectorStates.get(grant)
        if (!state) {
          grant.revoke()
          continue
        }
        const isInitiator = sameTurn(grant.binding, options?.expandForTurn)
        for (const [name, entry] of [...state.tools.entries()]) {
          const next = nextCatalog.get(name)
          if (!next || next.contractHash !== entry.contractHash) {
            state.tools.delete(name)
            state.nextGen += 1
            for (const pending of entry.pendingApprovals) pending.abort()
            entry.pendingApprovals.clear()
            continue
          }
          if (entry.access === 'read' && next.access !== 'read') {
            entry.access = next.access
            entry.generation = state.nextGen++
            for (const pending of entry.pendingApprovals) pending.abort()
            entry.pendingApprovals.clear()
          } else if (entry.access !== 'read' && next.access === 'read' && allowExpandTool(name, isInitiator)) {
            entry.access = next.access
            entry.generation = state.nextGen++
            for (const pending of entry.pendingApprovals) pending.abort()
            entry.pendingApprovals.clear()
            expandedTools.push(name)
          }
        }
        if (isInitiator) {
          for (const [name, next] of nextCatalog) {
            if (!state.tools.has(name) && allowExpandTool(name, true)) {
              state.tools.set(name, {
                generation: state.nextGen++,
                access: next.access,
                contractHash: next.contractHash,
                pendingApprovals: new Set(),
              })
              expandedTools.push(name)
            }
          }
        }
        if (state.tools.size === 0) grant.revoke()
      }
      return expandedTools
    },
    revokeTurnGrants(turnId: string, exceptGrantId?: string) {
      for (const grant of grants.values()) if (grant.binding.turnId === turnId && grant.id !== exceptGrantId) grant.revoke()
    },
  }
}

export type BrokerGrant = NonNullable<ReturnType<ReturnType<typeof createBrokerGrants>['authenticate']>>
