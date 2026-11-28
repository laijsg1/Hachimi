import type { McpServer } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import type { BrokerGrant, DesktopBinding, createBrokerGrants } from './broker-grants.ts'
import type { DesktopToolManifest } from './broker-desktop-manifest.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { freezeCall } from './broker-tools.ts'
import { DesktopMcpRpcError } from './desktop-mcp-bridge.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { TurnProgress } from './turn-progress.ts'

export type DesktopMount = { bridge: DesktopMcpBridge; lease: DesktopLease; tools: DesktopToolManifest }

export function mountDesktop(grants: ReturnType<typeof createBrokerGrants>, url: string, task: TurnV2,
  { bridge, lease: desktop, tools }: DesktopMount, progress: TurnProgress, parent: AbortSignal, existingCount: number,
  onExternalCall?: () => void) {
  let session: ReturnType<DesktopMcpBridge['openSession']> | undefined
  let release: (() => void) | undefined
  let closing: Promise<void> | undefined
  function close() {
    closing ??= (session?.then((opened) => opened.close(), () => undefined) ?? Promise.resolve())
      .finally(() => release?.())
    return closing
  }
  const grant = grants.issue({
    turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation,
    desktopTools: structuredClone(tools),
    acquire() {
      if (release) return 'acquired'
      const lease = desktop.acquireAgent(task.id)
      if (lease.status === 'acquired') release = lease.release
      return lease.status
    },
    session(signal) {
      signal.throwIfAborted()
      session ??= bridge.openSession(signal).catch((error: unknown) => {
        session = undefined
        throw error
      })
      return session
    },
  }, task, progress, parent, onExternalCall)
  grant.signal.addEventListener('abort', () => { void close() }, { once: true })
  const server = {
    type: 'http', name: existingCount === 0 ? 'hachimi' : 'hachimi_' + existingCount, url,
    headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }],
  } satisfies McpServer
  return { server, revoke() { grant.revoke(); return close() } }
}

function blockedByLease(lease: 'manual' | 'busy') {
  const text = lease === 'manual' ? '用户正在手动控制云电脑。请等待用户交还控制后再使用浏览器。'
    : '另一项任务正在使用云电脑。请稍后再使用浏览器。'
  return { content: [{ type: 'text', text }], isError: true }
}

const active = new WeakSet<BrokerGrant>()

export async function dispatchDesktop(grant: BrokerGrant, binding: DesktopBinding, { method, params }: BrokerRpc,
  valid: (grant: BrokerGrant) => boolean) {
  const check = () => {
    if (!valid(grant)) throw new BrokerError(401, 'broker_grant_invalid')
  }
  check()
  if (method === 'tools/list') return { tools: binding.desktopTools }
  if (method !== 'tools/call') throw new BrokerError(400, 'broker_method_unknown')
  const call = freezeCall(params)
  if (!binding.desktopTools.some(({ name }) => name === call.name)) throw new BrokerError(403, 'broker_tool_denied')
  if (active.has(grant)) throw new BrokerError(429, 'broker_call_limit')
  active.add(grant)
  try {
    const lease = binding.acquire()
    if (lease !== 'acquired') return blockedByLease(lease)
    const session = await binding.session(grant.signal)
    check()
    grant.progress.observe('正在操作云电脑浏览器…')
    grant.onExternalCall()
    const result = await session.callTool(call.name, JSON.parse(call.canonical), grant.signal)
    check()
    return result
  } catch (error) {
    check()
    if (error instanceof BrokerError || error instanceof DesktopMcpRpcError) throw error
    throw new BrokerError(error instanceof Error && error.name === 'TimeoutError' ? 504 : 502, 'desktop_mcp_upstream_unavailable')
  } finally {
    active.delete(grant)
  }
}
