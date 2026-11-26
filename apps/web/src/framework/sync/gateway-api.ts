import { messageSchema, permissionRequestSchema, sessionSchema, sessionSnapshotSchema, wsTicketSchema } from '@hachimi/protocol'
import type { PermissionDecision } from '@hachimi/protocol'

export class GatewayError extends Error {
  readonly status: number

  constructor(status: number) {
    super('网关请求失败')
    this.status = status
  }
}

function readList<T>(response: unknown, key: string, schema: { parse: (input: unknown) => T }) {
  if (typeof response !== 'object' || response === null) throw new Error('网关响应无效')
  const values: unknown = Reflect.get(response, key)
  if (!Array.isArray(values)) throw new Error('网关列表无效')
  return values.map((value: unknown) => schema.parse(value))
}

export const messagePageSize = 100

export function createGatewayApi(origin: string, bearerToken: string, signal: AbortSignal) {
  async function request(path: string, options: { post?: object; timeout?: boolean } = {}): Promise<unknown> {
    const headers = new Headers({ Authorization: 'Bearer ' + bearerToken })
    if (options.post) headers.set('Content-Type', 'application/json')
    const response = await fetch(new URL('/api/' + path, origin), {
      method: options.post ? 'POST' : 'GET',
      headers,
      body: options.post && JSON.stringify(options.post),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: options.timeout ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : signal,
    })
    if (!response.ok) throw new GatewayError(response.status)
    return response.json()
  }

  const sessionPath = (id: string) => 'sessions/' + encodeURIComponent(id)

  return {
    async ticket() {
      return wsTicketSchema.parse(await request('ws-ticket', { post: {}, timeout: true }))
    },
    async sessions(changedSince: number) {
      const response = await request('sessions?changed_since=' + changedSince, { timeout: true })
      return readList(response, 'sessions', sessionSchema)
    },
    async createSession(title: string) {
      return sessionSchema.parse(await request('sessions', { post: { title } }))
    },
    async snapshot(id: string) {
      return sessionSnapshotSchema.parse(await request(sessionPath(id) + '/snapshot', { timeout: true }))
    },
    async messages(id: string, afterSeq: number) {
      const response = await request(sessionPath(id) + '/messages?after_seq=' + afterSeq + '&limit=' + messagePageSize,
        { timeout: true })
      return readList(response, 'messages', messageSchema)
    },
    async send(id: string, localId: string, text: string) {
      return messageSchema.parse(await request(sessionPath(id) + '/messages', { post: { localId, text } }))
    },
    async cancel(id: string) {
      await request(sessionPath(id) + '/cancel', { post: {}, timeout: true })
    },
    async resolve(id: string, decision: PermissionDecision) {
      return permissionRequestSchema.parse(await request('permissions/' + encodeURIComponent(id) + '/resolve',
        { post: decision, timeout: true }))
    },
  }
}

export type GatewayApi = ReturnType<typeof createGatewayApi>
