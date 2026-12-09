import { mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { isDeepStrictEqual } from 'node:util'
import { routerWire } from './scoped-router.ts'
import { isRecord } from './session-updates.ts'
import { maxWorkerMcpServers, workerSessionId } from './worker-cache-scope.ts'
import type { WorkerActivation } from './worker-cache-scope.ts'

export type ScopedProject = { cwd: string; reportScope: string; preparedReport?: boolean; validate: (cwd: string) => { cwd: string } }
export const defaultScopedBrokerPort = 18788
export const scopedWorkerArgs = ['acp', '--sandbox', '--include-default-customizations=false'] as const
export const seatbeltWorkerArgs = ['acp', '--include-default-customizations=false'] as const
const sessionMethods = new Set(['session/prompt', 'session/cancel', 'session/set_mode', 'session/set_config_option'])
const preSession = new Set(['initialize', '$/cancel_request'])
const forbidden = new Set(['authenticate', 'logout', 'auth/login', 'auth/logout'])
const validId = (value: unknown) => typeof value === 'string' || Number.isSafeInteger(value)

function brokerServers(servers: unknown[], brokerPort: number | undefined) {
  if (!servers.length) return true
  if (!Number.isInteger(brokerPort) || servers.length > maxWorkerMcpServers) return false
  const names = new Set<string>()
  for (const server of servers) {
    if (!isRecord(server) || Object.keys(server).length !== 4 || server.type !== 'http' || typeof server.name !== 'string'
      || !/^hachimi(?:_(?:workbench|desktop|memory|handback|c_[a-f0-9]{12}))?$/u.test(server.name) || names.has(server.name)
      || server.url !== 'http://127.0.0.1:' + brokerPort + '/mcp'
      || !Array.isArray(server.headers) || server.headers.length !== 1) return false
    const [header] = server.headers as unknown[]
    if (!isRecord(header) || Object.keys(header).length !== 2 || header.name !== 'Authorization' || typeof header.value !== 'string'
      || !/^Bearer [A-Za-z0-9_-]{43}$/u.test(header.value)) return false
    names.add(server.name)
  }
  return true
}

async function reportDirectory(workspace: string, report: string, prepared: boolean) {
  const root = join(workspace, 'reports')
  if (dirname(report) !== root || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(basename(report))) {
    throw new Error('Worker 报告目录无效')
  }
  const canonicalRoot = join(await realpath(workspace), 'reports')
  if (await realpath(root) !== canonicalRoot) throw new Error('Worker 报告目录无效')
  if (!prepared) await mkdir(report, { mode: 0o750 })
  if (await realpath(report) !== join(canonicalRoot, basename(report))) throw new Error('Worker 报告目录无效')
}

export function scopedWorkerWire(workspace?: string, brokerPort?: number, project?: ScopedProject, scope?: WorkerActivation) {
  const root = workspace && resolve(workspace)
  const scoped = Boolean(root || project || scope)
  let opening: { requestId: unknown; approvedId?: string } | undefined
  let opened = false
  let activeId: string | undefined
  let prompted = false
  const output = scoped ? routerWire((frame) => {
    if (!opening || 'method' in frame || frame.id !== opening.requestId) return
    const { approvedId } = opening
    opening = undefined
    if ('error' in frame || !isRecord(frame.result)) return
    const returned = frame.result.sessionId
    const id = returned === undefined ? approvedId : returned
    if (typeof id !== 'string' || (approvedId && id !== approvedId)) throw new Error('Worker 会话 ID 无效')
    activeId = workerSessionId(id)
  }) : undefined

  async function check(frame: unknown) {
    if (!isRecord(frame)) throw new Error('Worker 请求无效')
    const { method, params, id } = frame
    if (typeof method === 'string' && forbidden.has(method)) throw new Error('Worker 禁止账户操作')
    if (!scoped) return
    if (frame.jsonrpc !== '2.0') throw new Error('Worker 请求版本无效')
    if (method === undefined && validId(id) && ('result' in frame || 'error' in frame)) return
    if (typeof method !== 'string') throw new Error('Worker 请求无效')
    if (preSession.has(method)) return
    if (sessionMethods.has(method)) {
      if (!activeId || !isRecord(params) || params.sessionId !== activeId) throw new Error('Worker 活动会话无效')
      if (scope && method === 'session/prompt') {
        if (prompted) throw new Error('Worker 当前激活已经发送')
        prompted = true
      }
      return
    }
    const resume = method === 'session/resume'
    if (method !== 'session/new' && !resume) throw new Error('Worker 方法未授权')
    if (opened || !validId(id) || !isRecord(params) || typeof params.cwd !== 'string' || !Array.isArray(params.mcpServers)
      || !brokerServers(params.mcpServers, brokerPort) || Object.keys(params).some((key) =>
        key !== 'cwd' && key !== 'mcpServers' && key !== '_meta' && !(resume && key === 'sessionId'))) {
      throw new Error('Worker 会话目录或工具配置无效')
    }
    if (resume ? !scope?.sessionId || params.sessionId !== scope.sessionId : scope?.sessionId) throw new Error('Worker 恢复会话未授权')
    if (scope) {
      const metadata = scope.systemPromptAppend === undefined ? undefined : { antigravity: { systemPrompt: { append: scope.systemPromptAppend } } }
      if (params.cwd !== scope.cwd || await realpath(params.cwd) !== scope.cwd || !isDeepStrictEqual(params.mcpServers, scope.mcpServers)
        || !isDeepStrictEqual(params._meta, metadata)) throw new Error('Worker 会话边界不匹配')
    }
    if (project && (params.cwd !== project.cwd || project.validate(params.cwd).cwd !== params.cwd)) {
      throw new Error('Worker 项目目录无效')
    }
    if (root) {
      const reportScope = scope?.reportScope ?? project?.reportScope
      await reportDirectory(root, reportScope ? join(root, 'reports', reportScope) : params.cwd, Boolean(project?.preparedReport))
    }
    opened = true
    opening = { requestId: id, approvedId: resume ? scope?.sessionId : undefined }
  }

  let pending: Buffer[] = []
  let pendingBytes = 0
  const input = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const process = async () => {
        let start = 0
        for (let end = chunk.indexOf(10, start); end !== -1; end = chunk.indexOf(10, start)) {
          const tail = chunk.subarray(start, end + 1)
          const size = pendingBytes + tail.length
          if (size > 13 * 1024 * 1024) throw new Error('Worker 请求过大')
          const line = pendingBytes ? Buffer.concat([...pending, tail], size) : tail
          pending = []
          pendingBytes = 0
          await check(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)))
          this.push(line)
          start = end + 1
        }
        const rest = chunk.subarray(start)
        if (rest.length) {
          pendingBytes += rest.length
          if (pendingBytes > 13 * 1024 * 1024) throw new Error('Worker 请求过大')
          pending.push(rest)
        }
      }
      void process().then(() => callback(), callback)
    },
    flush(callback) { callback(pendingBytes ? new Error('Worker 请求不完整') : undefined) },
  })
  return { input, output, sessionId: () => activeId }
}

export function scopedWorkerInput(...args: Parameters<typeof scopedWorkerWire>) {
  return scopedWorkerWire(...args).input
}
