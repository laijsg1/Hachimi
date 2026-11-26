import { capabilitiesSchema, cronJobSchema, messageSchema, permissionRequestSchema, sessionSchema, sessionSnapshotSchema, wsTicketSchema } from '@hachimi/protocol'
import type { CreateReminder, DesktopMode, PermissionDecision, UpdateReminder } from '@hachimi/protocol'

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
  async function transport(path: string, options: { method?: string; body?: object; timeout?: boolean } = {}) {
    const headers = new Headers({ Authorization: 'Bearer ' + bearerToken })
    if (options.body) headers.set('Content-Type', 'application/json')
    const response = await fetch(new URL('/api/' + path, origin), {
      method: options.method ?? 'GET',
      headers,
      body: options.body && JSON.stringify(options.body),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: options.timeout ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : signal,
    })
    if (!response.ok) throw new GatewayError(response.status)
    return response
  }

  async function request(path: string, options?: Parameters<typeof transport>[1]): Promise<unknown> {
    const response = await transport(path, options)
    if (response.status !== 204) return response.json()
  }

  const sessionPath = (id: string) => 'sessions/' + encodeURIComponent(id)

  return {
    async capabilities() {
      return capabilitiesSchema.parse(await request('capabilities', { timeout: true }))
    },
    async desktopTicket(mode: DesktopMode, deviceId: string) {
      return wsTicketSchema.parse(await request('desktop/ticket', { method: 'POST', body: { mode, deviceId }, timeout: true }))
    },
    async releaseDesktop(deviceId: string) {
      await request('desktop/release', { method: 'POST', body: { deviceId }, timeout: true })
    },
    async registerPushToken(token: string) {
      await request('push-tokens', { method: 'POST', body: { token }, timeout: true })
    },
    async deletePushToken(token: string) {
      await request('push-tokens/' + encodeURIComponent(token), { method: 'DELETE', timeout: true })
    },
    async reminders() {
      return readList(await request('reminders', { timeout: true }), 'reminders', cronJobSchema)
    },
    async createReminder(input: CreateReminder) {
      return cronJobSchema.parse(await request('reminders', { method: 'POST', body: input, timeout: true }))
    },
    async updateReminder(id: string, input: UpdateReminder) {
      return cronJobSchema.parse(await request('reminders/' + encodeURIComponent(id),
        { method: 'PATCH', body: input, timeout: true }))
    },
    async deleteReminder(id: string) {
      await request('reminders/' + encodeURIComponent(id), { method: 'DELETE', timeout: true })
    },
    async report(name: string) {
      const response = await transport('workspace/files/' + encodeURIComponent(name), { timeout: true })
      return response.blob()
    },
    async ticket() {
      return wsTicketSchema.parse(await request('ws-ticket', { method: 'POST', body: {}, timeout: true }))
    },
    async sessions(changedSince: number) {
      const response = await request('sessions?changed_since=' + changedSince, { timeout: true })
      return readList(response, 'sessions', sessionSchema)
    },
    async createSession(title: string) {
      return sessionSchema.parse(await request('sessions', { method: 'POST', body: { title } }))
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
      return messageSchema.parse(await request(sessionPath(id) + '/messages', { method: 'POST', body: { localId, text } }))
    },
    async cancel(id: string) {
      await request(sessionPath(id) + '/cancel', { method: 'POST', body: {}, timeout: true })
    },
    async resolve(id: string, decision: PermissionDecision) {
      return permissionRequestSchema.parse(await request('permissions/' + encodeURIComponent(id) + '/resolve',
        { method: 'POST', body: decision, timeout: true }))
    },
  }
}

export type GatewayApi = ReturnType<typeof createGatewayApi>
