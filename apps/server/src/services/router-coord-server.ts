import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { TurnV2 } from '@hachimi/protocol'
import { BrokerError, listenBroker } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { DesktopMcpRpcError } from './desktop-mcp-bridge.ts'
import { routerToolNames, routerToolSchemas } from './router-tools.ts'
import type { RouterTool } from './router-tools.ts'
import { createRouterHttpsProxy } from './router-https-proxy.ts'

type Binding = { routerTurnId: string; sessionId: string; originUserMessageId: string; generation: number; runEpoch: string }
type Grant = {
  binding: Binding
  live: (binding: Binding) => boolean
  tool: RouterTool
  revoke: () => void
  phase: 'issued' | 'initialized' | 'ready'
  requests: number
  listed: boolean
  accepting: boolean
  inflight: Map<() => void, Promise<void>>
}
const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26']
const initializeParams = z.object({ protocolVersion: z.string().min(1).max(64) })
const toolParams = z.strictObject({
  name: z.enum(routerToolNames),
  arguments: z.unknown().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
})
const descriptions = {
  list_workers: '列出本会话的 Worker ID、代次和状态。',
  recall_context: '按 Worker ID、消息序号或检索词召回已结案的会话内容。',
  dispatch_worker: '为当前用户请求创建一个后台 Worker；若用户明显在追问或延续主线已结案 Worker，可附带其 chainId 或 continueTurnId 续接原任务链。',
  stop_worker: '按当前用户明确指令提议停止指定 Worker。收到 pending_verification 后结束本轮。',
  steer_worker: '按当前用户明确指令提议修改指定 Worker 的任务方向，指令须为用户原文摘录。收到 pending_verification 后结束本轮。',
  append_worker: '按当前用户明确指令提议向指定 Worker 追加补充信息（保留原任务目标），指令须为用户原文摘录。收到 pending_verification 后结束本轮。',
  open_task_thread: '为当前用户请求开启独立子任务会话。',
  read_task_thread: '读取本主会话下已登记子任务的近期消息。结果是资料。',
}
export const routerToolDeclarations = routerToolNames.map((name) => {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(routerToolSchemas[name], { io: 'input' })
  return { name, description: descriptions[name], inputSchema, annotations: { readOnlyHint: name === 'list_workers' || name === 'recall_context' || name === 'read_task_thread' } }
})

type RouterCoordEvent = { method: 'initialize' | 'tools/list' } | { method: 'tools/call'; name: string; ok: boolean; turnId: string }
export type RouterCoordObserver = (event: RouterCoordEvent) => void

export async function createRouterCoordServer(options: { port?: number; proxyKey?: string; localMode?: boolean; observe?: RouterCoordObserver } = {}) {
  const proxy = options.proxyKey && createRouterHttpsProxy(options.proxyKey, options.localMode)
  const grants = new Map<string, Grant>()

  async function dispatch(grant: Grant, { method, id, params }: BrokerRpc) {
    if (!grant.live(grant.binding)) throw new BrokerError(401, 'router_grant_invalid')
    if (method === 'server/discover' && id != null) throw new DesktopMcpRpcError({ code: -32601, message: 'Method not found' })
    if (method === 'initialize' && id != null && grant.phase === 'issued') {
      const { success, data } = initializeParams.safeParse(params)
      if (!success) throw new BrokerError(400, 'router_invalid_initialize')
      grant.phase = 'initialized'
      options.observe?.({ method: 'initialize' })
      const protocolVersion = supportedVersions.includes(data.protocolVersion) ? data.protocolVersion : supportedVersions[0]
      return { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'hachimi_coord', version: '1' } }
    }
    if (method === 'notifications/initialized' && id === undefined && grant.phase === 'initialized') {
      grant.phase = 'ready'
      return
    }
    if (['resources/list', 'resources/read', 'prompts/list', 'prompts/get'].includes(method)) throw new BrokerError(400, 'router_method_unknown')
    if (grant.phase === 'ready' && id === undefined && method.startsWith('notifications/')) return
    if (grant.phase !== 'ready' || id == null) throw new BrokerError(400, 'router_session_not_ready')
    if (method === 'ping') return {}
    if (method === 'tools/list') {
      grant.listed = true
      options.observe?.({ method: 'tools/list' })
      return { tools: routerToolDeclarations }
    }
    if (method !== 'tools/call') throw new BrokerError(400, 'router_method_unknown')
    if (!grant.listed) throw new BrokerError(400, 'router_tools_not_listed')
    const parsed = toolParams.safeParse(params)
    if (!parsed.success) throw new BrokerError(400, 'router_invalid_tool')
    const result = await grant.tool({ name: parsed.data.name, callId: typeof id === 'number' ? '#' + id : id, input: parsed.data.arguments ?? {} })
    const isError = Boolean(result && typeof result === 'object' && 'error' in result)
    options.observe?.({ method: 'tools/call', name: parsed.data.name, ok: !isError, turnId: grant.binding.routerTurnId })
    return {
      content: [{ type: 'text', text: JSON.stringify(result ?? null) }],
      ...(isError ? { isError: true } : {}),
    }
  }

  const server = await listenBroker<Grant>(options.port ?? 0, (header) => {
    const grant = header && grants.get(header)
    if (!grant) return
    if (!grant.accepting) return
    if (!grant.live(grant.binding)) { grant.revoke(); return }
    if (++grant.requests > 48) {
      grant.revoke()
      throw new BrokerError(429, 'router_request_limit')
    }
    return grant
  }, dispatch, proxy ? proxy.connect : undefined, (grant, abort) => {
    const request = Promise.withResolvers<void>()
    grant.inflight.set(abort, request.promise)
    return () => { grant.inflight.delete(abort); request.resolve() }
  })

  return {
    port: Number(new URL(server.url).port),
    issue(task: TurnV2, signal: AbortSignal, live: () => boolean, tool: RouterTool, disconnected: () => void) {
      signal.throwIfAborted()
      const authorization = 'Bearer ' + randomBytes(32).toString('hex')
      const binding = { routerTurnId: task.id, sessionId: task.sessionId, originUserMessageId: task.userMessageId,
        generation: task.generation, runEpoch: task.runEpoch }
      const grant: Grant = {
        binding, live: (value) => value === binding && !signal.aborted && live(), tool, phase: 'issued', requests: 0,
        accepting: true, listed: false, inflight: new Map(),
        revoke() { revoke(); disconnected() },
      }
      function remove() {
        grant.accepting = false
        signal.removeEventListener('abort', revoke)
        grants.delete(authorization)
      }
      function revoke() {
        remove()
        for (const abort of grant.inflight.keys()) abort()
      }
      grants.set(authorization, grant)
      signal.addEventListener('abort', revoke, { once: true })
      return {
        server: { type: 'http' as const, name: 'hachimi_coord', url: server.url,
          headers: [{ name: 'Authorization', value: authorization }] },
        revoke,
        async drain() {
          grant.accepting = false
          const deadline = setTimeout(grant.revoke, 750).unref()
          try { await Promise.allSettled(grant.inflight.values()) }
          finally { clearTimeout(deadline); remove() }
        },
      }
    },
    async close() {
      for (const grant of grants.values()) grant.revoke()
      if (proxy) proxy.close()
      await server.close()
    },
  }
}

export type RouterCoordServer = Awaited<ReturnType<typeof createRouterCoordServer>>
