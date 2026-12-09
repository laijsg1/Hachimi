import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { once } from 'node:events'
import { primaryBootstrapSchema, primaryMessageResponseSchema, primaryTasksResponseSchema, wsFrameSchema, wsFrameV2Schema, wsTicketSchema } from '@hachimi/protocol'
import { expect } from 'vitest'
import type { IsolatedServerOptions } from '../../src/isolated-process.ts'
import { createIsolation, startGatewayProcess, startIsolatedServer } from '../../src/isolated-process.ts'

type Instance = Awaited<ReturnType<typeof startIsolatedServer>>

export async function workbenchFixture(apnsUrl = 'http://127.0.0.1:9') {
  const isolation = await createIsolation()
  const scenarioPath = join(isolation.root, 'scenario.json')
  const dumpPath = join(isolation.root, 'dump.json')
  const authToken = 'isolated-workbench-token'
  let instance: Instance | undefined
  const headers = { authorization: 'Bearer ' + authToken }
  function url() {
    if (!instance) throw new Error('fixture not started')
    return instance.url
  }
  const api = (path: string, method = 'GET', body?: unknown) => fetch(url() + '/api/' + path, {
    method, headers: { ...headers, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const tasks = async () => primaryTasksResponseSchema.parse(await (await api('primary/tasks?limit=100')).json()).tasks
  const sockets = new Set<WebSocket>()
  return {
    isolation, api, headers, url,
    async start(scenario?: object, options: IsolatedServerOptions = {}) {
      if (scenario) await writeFile(scenarioPath, JSON.stringify(scenario))
      instance = await startIsolatedServer(isolation, apnsUrl, { authToken, fakeAgy: { scenarioPath, dumpPath }, ...options })
      return instance
    },
    async startGateway(entry: string, env: NodeJS.ProcessEnv, onOutput?: (chunk: string) => void) {
      instance = await startGatewayProcess(entry, isolation.workspace, { ...env, HACHIMI_AUTH_TOKEN: authToken }, [], onOutput)
      return instance
    },
    async stop(signal?: 'SIGTERM' | 'SIGKILL') {
      for (const socket of sockets) socket.terminate()
      sockets.clear()
      const result = await instance?.stop(signal)
      instance = undefined
      return result
    },
    async close() {
      await this.stop()
      await isolation.cleanup()
    },
    async bootstrap(query = '') {
      const response = await api('primary/bootstrap' + query)
      return primaryBootstrapSchema.parse(await response.json())
    },
    async send(localId: string, text?: string, attachmentIds?: string[], replyToMessageId?: string) {
      const response = await api('primary/messages', 'POST', { localId, text, attachmentIds, replyToMessageId })
      expect(response.status).toBe(200)
      const parsed = primaryMessageResponseSchema.parse(await response.json())
      if (!parsed.turn) throw new Error('router turn missing')
      return { ...parsed, turn: parsed.turn }
    },
    tasks,
    async workerFor(router: string) {
      let matches: Awaited<ReturnType<typeof tasks>> = []
      await expect.poll(async () => {
        matches = (await tasks()).filter((task) => task.parentTurnId === router && task.source === 'worker')
        return matches.length
      }, { timeout: 7000 }).toBe(1)
      const [worker] = matches
      if (!worker) throw new Error('worker missing')
      return worker
    },
    reached(name: string) {
      return access(join(isolation.gateDir, name + '.reached')).then(() => true, () => false)
    },
    release(name: string) {
      return writeFile(join(isolation.gateDir, name + '.release'), '')
    },
    async prompts() {
      const value = await readFile(dumpPath + '.prompts', 'utf8').catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
        throw error
      })
      return value.trim().split('\n').filter(Boolean).map((line) => {
        const result: { pid: number; sessionId: string; cwd: string } = JSON.parse(line)
        expect(result).toMatchObject({ pid: expect.any(Number), sessionId: expect.any(String), cwd: expect.any(String) })
        return result
      })
    },
    async memoryPrompts() {
      const value = await readFile(dumpPath + '.memory.prompts', 'utf8')
      return value.trim().split('\n').map((line) => JSON.parse(line) as { sessionId: string; pid: number; textBlocks: number })
    },
    effects: () => readFile(dumpPath + '.effects', 'utf8'),
    async socket(version?: 1 | 2, state: 'active' | 'background' = 'active', memoryItems: boolean | 'v2' = false, taskThreads = false) {
      const { ticket } = wsTicketSchema.parse(await (await api('ws-ticket', 'POST')).json())
      const socket = new WebSocket(url().replace(/^http:/u, 'ws:') + '/ws?appState=' + state + '&ticket=' + ticket
        + (version ? '&protocol=' + version : '') + (memoryItems ? '&memory=items' : '')
        + (memoryItems === 'v2' ? '&memoryV2=1' : '') + (taskThreads ? '&taskThreads=1' : ''))
      sockets.add(socket)
      const schema = version === 2 ? wsFrameV2Schema : wsFrameSchema
      const frames: (typeof schema)['_output'][] = []
      const invalid: unknown[] = []
      const rawFrames: string[] = []
      socket.on('message', (bytes) => {
        const raw = bytes.toString()
        rawFrames.push(raw)
        const result = schema.safeParse(JSON.parse(raw))
        if (result.success) frames.push(result.data)
        else invalid.push(result.error)
      })
      await once(socket, 'open')
      return {
        frames, invalid, rawFrames,
        async close() {
          const closed = once(socket, 'close')
          socket.close()
          await closed
          sockets.delete(socket)
        },
      }
    },
  }
}

export const chunk = (text: string) => ({ type: 'update', update: {
  sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
} })
export const gate = (name: string) => ({ type: 'gate', name })
