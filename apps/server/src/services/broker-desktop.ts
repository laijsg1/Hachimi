import type { McpServer } from '@agentclientprotocol/sdk'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import type { BrokerGrant, DesktopBinding, createBrokerGrants } from './broker-grants.ts'
import { BrokerError } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { DesktopMcpRpcError } from './desktop-mcp-bridge.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import type { TurnProgress } from './turn-progress.ts'

const toolCall = z.object({ name: z.string().min(1), arguments: z.record(z.string(), z.unknown()).optional() })

export function mountDesktop(grants: ReturnType<typeof createBrokerGrants>, url: string, task: TurnV2, bridge: DesktopMcpBridge,
  leaseCheck: () => boolean, progress: TurnProgress, parent: AbortSignal, existingCount: number) {
  let session: ReturnType<DesktopMcpBridge['openSession']> | undefined
  let closing: Promise<void> | undefined
  function close() {
    closing ??= session?.then((opened) => opened.close(), () => undefined) ?? Promise.resolve()
    return closing
  }
  const grant = grants.issue({
    turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation, leaseCheck,
    session(signal) {
      signal.throwIfAborted()
      if (!session) {
        session = bridge.openSession(signal).catch((error: unknown) => {
          session = undefined
          throw error
        })
      }
      return session
    },
  }, task, progress, parent)
  grant.signal.addEventListener('abort', () => { void close() }, { once: true })
  const server = {
    type: 'http', name: existingCount === 0 ? 'hachimi' : 'hachimi_' + existingCount, url,
    headers: [{ name: 'Authorization', value: 'Bearer ' + grant.token }],
  } satisfies McpServer
  return { server, revoke() { grant.revoke(); return close() } }
}

export async function dispatchDesktop(grant: BrokerGrant, binding: DesktopBinding, { method, params }: BrokerRpc,
  valid: (grant: BrokerGrant) => boolean) {
  if (method !== 'tools/call' && method !== 'tools/list') throw new BrokerError(400, 'broker_method_unknown')
  const call = method === 'tools/call' ? toolCall.safeParse(params) : undefined
  if (call && !call.success) throw new BrokerError(400, 'broker_params_invalid')
  const check = () => {
    if (!valid(grant)) throw new BrokerError(401, 'broker_grant_invalid')
  }
  check()
  try {
    const session = await binding.session(grant.signal)
    check()
    if (call) grant.progress.observe('正在操作云电脑浏览器…')
    const result = call ? await session.callTool(call.data.name, call.data.arguments, grant.signal)
      : await session.listTools(grant.signal, params)
    check()
    return result
  } catch (error) {
    check()
    if (error instanceof BrokerError || error instanceof DesktopMcpRpcError) throw error
    throw new BrokerError(error instanceof Error && error.name === 'TimeoutError' ? 504 : 502, 'desktop_mcp_upstream_unavailable')
  }
}
