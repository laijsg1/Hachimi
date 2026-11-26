import {
  cronJobSchema, memoryStateSchema, messageV2Schema, permissionRequestSchema, primaryBootstrapSchema,
  primaryMessageResponseSchema, primaryTasksResponseSchema, sessionConfigSchema, uploadedAttachmentSchema,
  v2CapabilitiesSchema, wsTicketSchema,
} from '@hachimi/protocol'
import type {
  CreateReminder, DesktopMode, MemoryKey, MemoryPatchRequest, PermissionDecision,
  PrimaryMessageRequest, SessionConfigPatch, UpdateReminder,
} from '@hachimi/protocol'
import { automationApi } from './automation-api.ts'
import { appsApi } from './apps-api.ts'
import { vaultApi } from './vault-api.ts'
import { gatewayOrigin } from '../gateway-origin.ts'

export class GatewayError extends Error {
  readonly status: number
  readonly code?: string

  constructor(status: number, code?: string) {
    super('网关请求失败')
    this.status = status
    this.code = code
  }
}

function readList<T>(response: unknown, key: string, schema: { parse: (input: unknown) => T }) {
  if (typeof response !== 'object' || response === null) throw new Error('网关响应无效')
  const values: unknown = Reflect.get(response, key)
  if (!Array.isArray(values)) throw new Error('网关列表无效')
  return values.map((value: unknown) => schema.parse(value))
}

export const messagePageSize = 100
export const historyPageSize = 50
export const taskPageSize = 20

export function createGatewayApi(serverUrl: string, bearerToken: string, signal: AbortSignal) {
  const origin = gatewayOrigin(serverUrl)
  async function transport(path: string, options: {
    method?: string; body?: object; file?: File; signal?: AbortSignal; timeoutMs?: number
  } = {}) {
    const headers = new Headers({ Authorization: 'Bearer ' + bearerToken })
    const signals = [signal, AbortSignal.timeout(options.timeoutMs ?? (options.file ? 120000 : 10000))]
    if (options.signal) signals.push(options.signal)
    if (options.body) headers.set('Content-Type', 'application/json')
    if (options.file) {
      headers.set('Content-Type', options.file.type || 'application/octet-stream')
      headers.set('X-File-Name', encodeURIComponent(options.file.name))
    }
    const response = await fetch(new URL('/api/' + path, origin), {
      method: options.method ?? 'GET',
      headers,
      body: options.file ?? (options.body && JSON.stringify(options.body)),
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any(signals),
    })
    if (!response.ok) {
      const body: unknown = /^(?:(?:apps|vault)\/|routines(?:\/|$)|heartbeat$)/u.test(path) ? await response.json().catch(() => undefined) : undefined
      const code = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : undefined
      throw new GatewayError(response.status, code)
    }
    return response
  }

  async function request(path: string, options?: Parameters<typeof transport>[1]): Promise<unknown> {
    const response = await transport(path, options)
    if (response.status !== 204) return response.json()
  }

  return {
    apps: appsApi(request),
    automation: automationApi(request),
    vault: vaultApi(request),
    async capabilities() {
      return v2CapabilitiesSchema.parse(await request('v2/capabilities'))
    },
    async desktopTicket(mode: DesktopMode, deviceId: string) {
      return wsTicketSchema.parse(await request('desktop/ticket', { method: 'POST', body: { mode, deviceId } }))
    },
    async releaseDesktop(deviceId: string) {
      await request('desktop/release', { method: 'POST', body: { deviceId } })
    },
    async registerPushToken(token: string) {
      await request('push-tokens', { method: 'POST', body: { token } })
    },
    async deletePushToken(token: string) {
      await request('push-tokens/' + encodeURIComponent(token), { method: 'DELETE' })
    },
    async reminders() {
      return readList(await request('reminders'), 'reminders', cronJobSchema)
    },
    async createReminder(input: CreateReminder) {
      return cronJobSchema.parse(await request('reminders', { method: 'POST', body: input }))
    },
    async updateReminder(id: string, input: UpdateReminder) {
      return cronJobSchema.parse(await request('reminders/' + encodeURIComponent(id),
        { method: 'PATCH', body: input }))
    },
    async deleteReminder(id: string) {
      await request('reminders/' + encodeURIComponent(id), { method: 'DELETE' })
    },
    async attachment(path: string, signal?: AbortSignal) {
      const prefix = ['/api/attachments/', '/api/workspace/files/'].find((prefix) => path.startsWith(prefix))
      const name = prefix && decodeURIComponent(path.slice(prefix.length))
      if (!prefix || !name || name === '.' || name === '..' || /[/\\]/u.test(name)) throw new Error('附件地址无效')
      const response = await transport(prefix.slice(5) + encodeURIComponent(name), { signal })
      return response.blob()
    },
    async upload(file: File, signal: AbortSignal) {
      const response = await transport('attachments', { method: 'POST', file, signal })
      return uploadedAttachmentSchema.parse(await response.json())
    },
    async ticket() {
      return wsTicketSchema.parse(await request('ws-ticket', { method: 'POST', body: {} }))
    },
    async bootstrap() {
      return primaryBootstrapSchema.parse(await request(
        'primary/bootstrap?limit=' + historyPageSize + '&taskLimit=' + taskPageSize))
    },
    async messages(direction: 'after' | 'before', seq: number, limit: number) {
      const response = await request('primary/messages?' + direction + '_seq=' + seq + '&limit=' + limit)
      return readList(response, 'messages', messageV2Schema)
    },
    async tasks(offset: number, signal?: AbortSignal) {
      return primaryTasksResponseSchema.parse(await request('primary/tasks?limit=' + taskPageSize + '&offset=' + offset, { signal }))
    },
    async send(body: PrimaryMessageRequest) {
      return primaryMessageResponseSchema.parse(await request('primary/messages', { method: 'POST', body }))
    },
    async taskAction(id: string, expectedGeneration: number, instruction?: string) {
      const action = instruction === undefined ? 'cancel' : 'steer'
      await request('primary/turns/' + encodeURIComponent(id) + '/' + action, {
        method: 'POST', body: { expectedGeneration, instruction },
      })
    },
    async config() {
      return sessionConfigSchema.parse(await request('primary/config'))
    },
    async patchConfig(body: SessionConfigPatch) {
      return sessionConfigSchema.parse(await request('primary/config', { method: 'PATCH', body }))
    },
    async memory(signal?: AbortSignal) {
      return memoryStateSchema.parse(await request('memory', { signal }))
    },
    async patchMemory(key: MemoryKey, body: MemoryPatchRequest, signal: AbortSignal) {
      return memoryStateSchema.parse(await request('memory/' + key, { method: 'PATCH', body, signal }))
    },
    async resolve(id: string, decision: PermissionDecision) {
      return permissionRequestSchema.parse(await request('permissions/' + encodeURIComponent(id) + '/resolve',
        { method: 'POST', body: decision }))
    },
  }
}

export type GatewayApi = ReturnType<typeof createGatewayApi>
