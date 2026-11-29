import { mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { isRecord } from './session-updates.ts'

export type ScopedProject = { cwd: string; reportScope: string; preparedReport?: boolean; validate: (cwd: string) => { cwd: string } }
export const defaultScopedBrokerPort = 18788
export const scopedWorkerArgs = ['acp', '--sandbox', '--include-default-customizations=false'] as const
export const seatbeltWorkerArgs = ['acp', '--include-default-customizations=false'] as const
const projectMethods = new Set(['initialize', 'session/new', 'session/prompt', 'session/cancel',
  'session/set_mode', 'session/set_config_option', '$/cancel_request'])

function brokerServers(servers: unknown[], brokerPort: number | undefined) {
  if (!servers.length) return true
  if (!Number.isInteger(brokerPort) || servers.length > 32) return false
  const names = new Set<string>()
  for (const server of servers) {
    if (!isRecord(server) || server.type !== 'http' || typeof server.name !== 'string'
      || !/^hachimi(?:_[1-9]\d*)?$/u.test(server.name) || names.has(server.name)
      || server.url !== 'http://127.0.0.1:' + brokerPort + '/mcp'
      || !Array.isArray(server.headers) || server.headers.length !== 1) return false
    const [header] = server.headers as unknown[]
    if (!isRecord(header) || header.name !== 'Authorization' || typeof header.value !== 'string'
      || !/^Bearer [A-Za-z0-9_-]{43}$/u.test(header.value)) return false
    names.add(server.name)
  }
  return true
}

async function prepareSession(workspace: string | undefined, line: Buffer, brokerPort: number | undefined, project?: ScopedProject) {
  const frame: unknown = JSON.parse(line.toString('utf8'))
  if (!isRecord(frame)) throw new Error('Worker 请求无效')
  if (['authenticate', 'logout', 'auth/login', 'auth/logout'].includes(String(frame.method))) throw new Error('Worker 禁止账户操作')
  if (project && (frame.jsonrpc !== '2.0' || ('method' in frame
    ? typeof frame.method !== 'string' || !projectMethods.has(frame.method)
    : !('id' in frame) || (!('result' in frame) && !('error' in frame))))) throw new Error('Worker 项目请求无效')
  if (!workspace || frame.method !== 'session/new') return false
  const params = frame.params
  const root = join(workspace, 'reports')
  if (!isRecord(params) || typeof params.cwd !== 'string' || !Array.isArray(params.mcpServers)
    || !brokerServers(params.mcpServers, brokerPort)) throw new Error('Worker 会话目录或工具配置无效')
  if (project && (params.cwd !== project.cwd || project.validate(params.cwd).cwd !== params.cwd)) {
    throw new Error('Worker 项目目录无效')
  }
  const report = project ? join(root, project.reportScope) : params.cwd
  if (dirname(report) !== root || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(basename(report))) {
    throw new Error('Worker 报告目录无效')
  }
  const canonicalRoot = join(await realpath(workspace), 'reports')
  if (await realpath(root) !== canonicalRoot) throw new Error('Worker 报告目录无效')
  if (project?.preparedReport) {
    if (await realpath(report) !== join(canonicalRoot, project.reportScope)) throw new Error('Worker 报告目录无效')
    return true
  }
  const created = await mkdir(report, { mode: 0o750 }).then(() => true, (error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false
    throw error
  })
  if (!created || await realpath(report) !== join(canonicalRoot, basename(report))) throw new Error('Worker 会话目录已经存在或无效')
  return true
}

export function scopedWorkerInput(workspace?: string, brokerPort?: number, project?: ScopedProject) {
  const root = workspace && resolve(workspace)
  let pending: Buffer[] = []
  let pendingBytes = 0
  let projectSessionStarted = false
  return new Transform({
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
          const started = await prepareSession(root, line, brokerPort, project)
          if (project && started) {
            if (projectSessionStarted) throw new Error('Worker 项目会话已经启动')
            projectSessionStarted = true
          }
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
  })
}
