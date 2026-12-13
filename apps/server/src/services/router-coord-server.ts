import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { TurnV2 } from '@hachimi/protocol'
import { BrokerError, listenBroker } from './broker-http.ts'
import type { BrokerRpc } from './broker-http.ts'
import { DesktopMcpRpcError } from './desktop-mcp-bridge.ts'
import { memoryToolCallId } from './memory-tool.ts'
import { routerToolNames, routerToolSchemas } from './router-tools.ts'
import type { RouterTool } from './router-tools.ts'
import { createRouterHttpsProxy } from './router-https-proxy.ts'

type Binding = { routerTurnId: string; sessionId: string; originUserMessageId: string; generation: number; runEpoch: string }
type Grant = {
  kind: 'grant'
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
type TurnLease = {
  binding: Binding
  signal: AbortSignal
  live: () => boolean
  tool: RouterTool
  requests: number
  quotaExceeded: boolean
  accepting: boolean
  inflight: Set<Promise<void>>
  cleanupAbort: () => void
}
type Connection = {
  kind: 'connection'
  sessionId: string
  phase: 'issued' | 'initialized' | 'ready'
  listed: boolean
  accepting: boolean
  lateCalls: number
  inflight: Map<() => void, Promise<void>>
  turn?: TurnLease
  revoke: () => void
}
type AdmittedConnection = {
  kind: 'connection'
  connection: Connection
  admittedLease: TurnLease | undefined
  revoke: () => void
}
type AuthEntry = Grant | AdmittedConnection
const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26']
const initializeParams = z.object({ protocolVersion: z.string().min(1).max(64) })
const toolParams = z.strictObject({
  name: z.enum(routerToolNames),
  arguments: z.unknown().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
})
const descriptions = {
  memory: '添加、替换、合并或移除长期记忆，明确要求遗忘时使用 privacy。',
  list_workers: '列出本会话的 Worker ID、代次和状态。',
  recall_context: '按 Worker ID、消息序号或检索词召回已结案的会话内容；也可按 memory-index 用 memory 指针分页读取记忆，或用 { pointer: { kind: "ambient_watch", watchId } } 按需读取关注雷达条目及其跨源关联证据。',
  dispatch_worker: '为当前用户请求创建一个后台 Worker；若用户明显在追问或延续主线已结案 Worker，可附带其 chainId 或 continueTurnId 续接原任务链。',
  stop_worker: '按当前用户明确指令停止指定活跃 Worker；提交成功返回 status: cancelling 后，向用户简明确认。',
  steer_worker: '按当前用户明确指令修改指定活跃 Worker 的任务方向（可结合上下文将用户的短回复或选项展开为清晰明确的指令）；提交成功返回 status: cancelling 后，向用户简明确认。',
  append_worker: '按当前用户明确指令向指定活跃 Worker 追加补充信息（保留原任务目标，可结合上下文将用户的短回复或补充要求展开为清晰明确的指令）；提交成功返回 status: cancelling 后，向用户简明确认。',
  open_task_thread: '为当前用户请求开启独立子任务会话。',
  read_task_thread: '读取本主会话下已登记子任务的近期消息（支持传入 beforeSeq 向前翻页读取更早历史）。结果是资料。',
  reply_task_thread: '向本主会话下已登记的子任务会话转发/代回消息。普通主会话中用于将用户指示转达给对应子任务继续执行；后台子会话完成唤醒中仅在已有明确依据时向当前触发子会话自动代回（可附带 evidenceIds 引用依据 ID）。',
  settle_task_thread_checkin: '仅用于后台子会话完成唤醒轮次，显式声明结构化结算决策：notify_milestone（向用户汇报阶段里程碑）、ask_user（需用户决策/补充/处理阻塞，可指定 kind=decision|question|blocker 与 missingInfo）或 silent（仅当正常完成、无待核对外部操作且未达代回上限、且确无须打扰用户时静默结算）。',
  show_card: '向用户展示一张结构化交互卡片（单选/多选选项、快速回复按钮、跳转子会话或外部链接）。每轮最多 4 张，仅在提供明确选项或关键动作时克制使用。',
}
export const routerToolDeclarations = routerToolNames.map((name) => {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(routerToolSchemas[name], { io: 'input' })
  return { name, description: descriptions[name], inputSchema, annotations: { readOnlyHint: name === 'list_workers' || name === 'recall_context' || name === 'read_task_thread' || name === 'show_card' } }
})

type RouterCoordEvent = { method: 'initialize' | 'tools/list' } | { method: 'tools/call'; name: string; ok: boolean; turnId: string }
export type RouterCoordObserver = (event: RouterCoordEvent) => void

export async function createRouterCoordServer(options: { port?: number; proxyKey?: string; localMode?: boolean; observe?: RouterCoordObserver } = {}) {
  const proxy = options.proxyKey && createRouterHttpsProxy(options.proxyKey, options.localMode)
  const grants = new Map<string, Grant>()
  const connections = new Map<string, Connection>()

  function handleConnectionMeta(entry: { phase: 'issued' | 'initialized' | 'ready'; listed: boolean }, { method, id, params }: BrokerRpc) {
    if (method === 'server/discover' && id != null) throw new DesktopMcpRpcError({ code: -32601, message: 'Method not found' })
    if (method === 'initialize' && id != null && entry.phase === 'issued') {
      const { success, data } = initializeParams.safeParse(params)
      if (!success) throw new BrokerError(400, 'router_invalid_initialize')
      entry.phase = 'initialized'
      options.observe?.({ method: 'initialize' })
      const protocolVersion = supportedVersions.includes(data.protocolVersion) ? data.protocolVersion : supportedVersions[0]
      return { handled: true as const, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'hachimi_coord', version: '1' } } }
    }
    if (method === 'notifications/initialized' && id === undefined && entry.phase === 'initialized') {
      entry.phase = 'ready'
      return { handled: true as const, result: undefined }
    }
    if (['resources/list', 'resources/read', 'prompts/list', 'prompts/get'].includes(method)) throw new BrokerError(400, 'router_method_unknown')
    if (entry.phase !== 'issued' && id === undefined && method.startsWith('notifications/')) return { handled: true as const, result: undefined }
    if (entry.phase !== 'ready' || id == null) throw new BrokerError(400, 'router_session_not_ready')
    if (method === 'ping') return { handled: true as const, result: {} }
    if (method === 'tools/list') {
      entry.listed = true
      options.observe?.({ method: 'tools/list' })
      return { handled: true as const, result: { tools: routerToolDeclarations } }
    }
    if (method !== 'tools/call') throw new BrokerError(400, 'router_method_unknown')
    if (!entry.listed) throw new BrokerError(400, 'router_tools_not_listed')
    const parsed = toolParams.safeParse(params)
    if (!parsed.success) throw new BrokerError(400, 'router_invalid_tool')
    const { name, arguments: input } = parsed.data
    const legacyId = typeof id === 'number' ? '#' + id : id
    const callId = name === 'memory' ? memoryToolCallId(id) : legacyId
    return { handled: false as const, call: { name, callId, input: input ?? {} } }
  }

  async function dispatch(entry: AuthEntry, rpc: BrokerRpc) {
    if (entry.kind === 'grant') {
      if (!entry.live(entry.binding)) throw new BrokerError(401, 'router_grant_invalid')
      const meta = handleConnectionMeta(entry, rpc)
      if (meta.handled) return meta.result
      const result = await entry.tool(meta.call)
      const isError = Boolean(result && typeof result === 'object' && 'error' in result)
      options.observe?.({ method: 'tools/call', name: meta.call.name, ok: !isError, turnId: entry.binding.routerTurnId })
      return {
        content: [{ type: 'text', text: JSON.stringify(result ?? null) }],
        ...(isError ? { isError: true } : {}),
      }
    }
    if (!entry.connection.accepting) throw new BrokerError(401, 'router_grant_invalid')
    const { connection, admittedLease } = entry
    const meta = handleConnectionMeta(connection, rpc)
    if (meta.handled) return meta.result
    const lease = admittedLease
    if (!lease || connection.turn !== lease || !lease.accepting || !lease.live() || lease.signal.aborted) {
      connection.lateCalls++
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: 'router_turn_inactive' }) }],
        isError: true,
      }
    }
    if (lease.quotaExceeded || ++lease.requests > 48) {
      lease.quotaExceeded = true
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({
        error: 'router_request_limit', message: '本轮协调调用次数已达上限',
      }) }] }
    }
    const inflight = Promise.withResolvers<void>()
    lease.inflight.add(inflight.promise)
    try {
      const result = await lease.tool(meta.call)
      const isError = Boolean(result && typeof result === 'object' && 'error' in result)
      options.observe?.({ method: 'tools/call', name: meta.call.name, ok: !isError, turnId: lease.binding.routerTurnId })
      return {
        content: [{ type: 'text', text: JSON.stringify(result ?? null) }],
        ...(isError ? { isError: true } : {}),
      }
    } finally {
      lease.inflight.delete(inflight.promise)
      inflight.resolve()
    }
  }

  const server = await listenBroker<AuthEntry>(options.port ?? 0, (header) => {
    if (!header) return
    const conn = connections.get(header)
    if (conn) return conn.accepting ? { kind: 'connection', connection: conn, admittedLease: conn.turn, revoke: conn.revoke } : undefined
    const grant = grants.get(header)
    if (!grant) return
    if (!grant.accepting) return
    if (!grant.live(grant.binding)) { grant.revoke(); return }
    if (++grant.requests > 48) {
      grant.revoke()
      throw new BrokerError(429, 'router_request_limit')
    }
    return grant
  }, dispatch, proxy ? proxy.connect : undefined, (entry, abort) => {
    const request = Promise.withResolvers<void>()
    if (entry.kind === 'grant') {
      entry.inflight.set(abort, request.promise)
      return () => { entry.inflight.delete(abort); request.resolve() }
    }
    const { connection, admittedLease } = entry
    connection.inflight.set(abort, request.promise)
    const leaseInflight = admittedLease?.accepting ? request.promise : undefined
    if (leaseInflight) admittedLease!.inflight.add(leaseInflight)
    return () => {
      connection.inflight.delete(abort)
      if (leaseInflight) admittedLease!.inflight.delete(leaseInflight)
      request.resolve()
    }
  })

  return {
    port: Number(new URL(server.url).port),
    openConnection(sessionId: string, disconnected: () => void) {
      const authorization = 'Bearer ' + randomBytes(32).toString('hex')
      const conn: Connection = {
        kind: 'connection', sessionId, phase: 'issued', listed: false, accepting: true,
        lateCalls: 0, inflight: new Map(), revoke,
      }
      function remove() {
        conn.accepting = false
        if (conn.turn) {
          conn.turn.accepting = false
          conn.turn.cleanupAbort()
          conn.turn = undefined
        }
        connections.delete(authorization)
      }
      function revoke() {
        if (!conn.accepting && !connections.has(authorization)) return
        remove()
        for (const abort of conn.inflight.keys()) abort()
        disconnected()
      }
      connections.set(authorization, conn)
      return {
        server: {
          type: 'http' as const, name: 'hachimi_coord', url: server.url,
          headers: [{ name: 'Authorization', value: authorization }],
        },
        get live() { return conn.accepting },
        get lateCalls() { return conn.lateCalls },
        attachTurn(task: Pick<TurnV2, 'id' | 'sessionId' | 'userMessageId' | 'generation' | 'runEpoch'>, signal: AbortSignal, live: () => boolean, tool: RouterTool) {
          signal.throwIfAborted()
          if (!conn.accepting) throw new Error('router_connection_closed')
          if (conn.turn) {
            conn.turn.accepting = false
            conn.turn.cleanupAbort()
            conn.turn = undefined
          }
          const binding: Binding = {
            routerTurnId: task.id, sessionId: task.sessionId, originUserMessageId: task.userMessageId,
            generation: task.generation, runEpoch: task.runEpoch,
          }
          const onAbort = () => { lease.accepting = false }
          const lease: TurnLease = {
            binding, signal, live, tool, requests: 0, quotaExceeded: false, accepting: true, inflight: new Set(),
            cleanupAbort: () => signal.removeEventListener('abort', onAbort),
          }
          signal.addEventListener('abort', onAbort, { once: true })
          conn.turn = lease
          function detach() {
            lease.accepting = false
            lease.cleanupAbort()
            if (conn.turn === lease) conn.turn = undefined
          }
          async function drain() {
            lease.accepting = false
            let timedOut = false
            let timer: ReturnType<typeof setTimeout> | undefined
            if (lease.inflight.size > 0) {
              await Promise.race([
                Promise.allSettled(lease.inflight),
                new Promise<void>((resolve) => {
                  timer = setTimeout(() => { timedOut = true; resolve() }, 750).unref()
                }),
              ])
              clearTimeout(timer)
            }
            const clean = !timedOut && lease.inflight.size === 0
            detach()
            return clean
          }
          return { detach, drain }
        },
        revoke,
      }
    },
    issue(task: Pick<TurnV2, 'id' | 'sessionId' | 'userMessageId' | 'generation' | 'runEpoch'>, signal: AbortSignal, live: () => boolean, tool: RouterTool, disconnected: () => void) {
      signal.throwIfAborted()
      const authorization = 'Bearer ' + randomBytes(32).toString('hex')
      const binding = { routerTurnId: task.id, sessionId: task.sessionId, originUserMessageId: task.userMessageId,
        generation: task.generation, runEpoch: task.runEpoch }
      const grant: Grant = {
        kind: 'grant', binding, live: (value) => value === binding && !signal.aborted && live(), tool, phase: 'issued', requests: 0,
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
      for (const conn of connections.values()) conn.revoke()
      if (proxy) proxy.close()
      await server.close()
    },
  }
}

export type RouterCoordServer = Awaited<ReturnType<typeof createRouterCoordServer>>
export type RouterCoordConnection = ReturnType<RouterCoordServer['openConnection']>
