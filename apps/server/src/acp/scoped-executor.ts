import { mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { isRecord } from './session-updates.ts'

export const scopedWorkerArgs = ['acp', '--sandbox', '--agent', 'hachimi-workbench'] as const

async function prepareSession(workspace: string, line: Buffer) {
  const frame: unknown = JSON.parse(line.toString('utf8'))
  if (!isRecord(frame) || frame.method !== 'session/new') return
  const params = frame.params
  const root = join(workspace, 'reports')
  if (!isRecord(params) || typeof params.cwd !== 'string' || !Array.isArray(params.mcpServers)
    || params.mcpServers.length || dirname(params.cwd) !== root
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(basename(params.cwd))) {
    throw new Error('Worker 会话目录或工具配置无效')
  }
  const canonicalRoot = join(await realpath(workspace), 'reports')
  if (await realpath(root) !== canonicalRoot) throw new Error('Worker 报告目录无效')
  const created = await mkdir(params.cwd, { mode: 0o2750 }).then(() => true, (error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false
    throw error
  })
  if (!created || await realpath(params.cwd) !== join(canonicalRoot, basename(params.cwd))) throw new Error('Worker 会话目录已经存在或无效')
}

export function scopedWorkerInput(workspace: string) {
  const root = resolve(workspace)
  let pending: Buffer[] = []
  let pendingBytes = 0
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
          await prepareSession(root, line)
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
