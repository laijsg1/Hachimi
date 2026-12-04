import {
  desktopFocusResponseSchema, desktopTicketV2ResponseSchema, desktopViewsResponseSchema,
  cronJobSchema, memoryStateSchema, messageV2Schema, permissionRequestSchema, primaryBootstrapSchema,
  primaryMessageResponseSchema, taskPanelResponseSchema, sessionConfigSchema, uploadedAttachmentSchema,
  v2CapabilitiesSchema, wsTicketSchema, taskSourceSchema, taskSourceTitleSchema, taskThreadBootstrapSchema, taskThreadSchema,
} from '@hachimi/protocol'
import type {
  DesktopFocusRequest, DesktopMode, DesktopTicketRequest, PermissionDecision,
  PrimaryBootstrap, PrimaryMessageRequest, SessionConfigPatch, TaskThread, TaskThreadCreate,
} from '@hachimi/protocol'
import { automationApi } from './automation-api.ts'
import { appsApi } from './apps-api.ts'
import { vaultApi } from './vault-api.ts'
import { createGatewayTransport, GatewayError } from './gateway-transport.ts'

export { GatewayError } from './gateway-transport.ts'

function readList<T>(response: unknown, key: string, schema: { parse: (input: unknown) => T }) {
  if (typeof response !== 'object' || response === null) throw new Error('网关响应无效')
  const values: unknown = Reflect.get(response, key)
  if (!Array.isArray(values)) throw new Error('网关列表无效')
  return values.map((value: unknown) => schema.parse(value))
}

function sessionPath(sessionId?: string) {
  return sessionId ? 'task-threads/' + encodeURIComponent(sessionId) : 'primary'
}

export const messagePageSize = 100
export const historyPageSize = 50
export const taskPageSize = 20

export function createGatewayApi(serverUrl: string, bearerToken: string, signal: AbortSignal, onUnauthorized?: () => void) {
  const { request, transport } = createGatewayTransport(serverUrl, bearerToken, signal, onUnauthorized)

  return {
    apps: appsApi(request),
    automation: automationApi(request),
    vault: vaultApi(request),
    async capabilities() {
      return v2CapabilitiesSchema.parse(await request('v2/capabilities?waitForModels=0', { timeoutMs: 20_000 }))
    },
    async desktopTicket(mode: DesktopMode, deviceId: string) {
      return wsTicketSchema.parse(await request('desktop/ticket', { method: 'POST', body: { mode, deviceId } }))
    },
    async desktopViews() {
      return desktopViewsResponseSchema.parse(await request('desktop/views'))
    },
    async desktopTicketV2(params: Omit<DesktopTicketRequest, 'protocol'>) {
      return desktopTicketV2ResponseSchema.parse(await request('desktop/ticket', { method: 'POST', body: { ...params, protocol: 2 } }))
    },
    async desktopFocus(params: DesktopFocusRequest) {
      return desktopFocusResponseSchema.parse(await request('desktop/focus', { method: 'POST', body: params }))
    },
    async releaseDesktop(deviceId: string, leaseId?: number) {
      await request('desktop/release', { method: 'POST', body: { deviceId, leaseId } })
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
    async attachment(path: string, signal?: AbortSignal, preview = false) {
      const prefix = ['/api/attachments/', '/api/workspace/files/', '/api/reports/'].find((prefix) => path.startsWith(prefix))
      const name = prefix && decodeURIComponent(path.slice(prefix.length))
      if (!prefix || !name || name === '.' || name === '..' || /[/\\]/u.test(name)) throw new Error('附件地址无效')
      return transport(prefix.slice(5) + encodeURIComponent(name) + (preview ? '?preview=1' : ''),
        { signal, timeoutMs: preview ? 30_000 : undefined }, (response) => response.blob())
    },
    async upload(file: File, signal: AbortSignal) {
      return transport('attachments', { method: 'POST', file, signal },
        async (response) => uploadedAttachmentSchema.parse(await response.json()))
    },
    async hasLegacySession(id: string) {
      try {
        return await transport('sessions/' + encodeURIComponent(id) + '/messages?limit=1', {}, async (response) => {
          await response.body?.cancel()
          return true
        })
      } catch (error) {
        if (error instanceof GatewayError && error.status === 404) return false
        throw error
      }
    },
    async ticket() {
      return wsTicketSchema.parse(await request('ws-ticket', { method: 'POST', body: {} }))
    },
    async bootstrap(sessionId?: string): Promise<PrimaryBootstrap & { taskThread?: TaskThread }> {
      const tail = '/bootstrap?limit=' + historyPageSize + '&taskLimit=' + taskPageSize
      return sessionId
        ? taskThreadBootstrapSchema.parse(await request(sessionPath(sessionId) + tail))
        : primaryBootstrapSchema.parse(await request('primary' + tail + '&taskThreads=1'))
    },
    async messages(direction: 'after' | 'before', seq: number, limit: number, sessionId?: string) {
      const query = direction + '_seq=' + seq + '&limit=' + limit
      const response = await request(sessionPath(sessionId) + '/messages?' + query + (sessionId ? '' : '&taskThreads=1'))
      return readList(response, 'messages', messageV2Schema)
    },
    async taskPanel(offset: number, signal?: AbortSignal, sessionId?: string) {
      return taskPanelResponseSchema.parse(await request(sessionPath(sessionId) + '/tasks?view=panel&limit=' + taskPageSize + '&offset=' + offset, { signal }))
    },
    async send(body: PrimaryMessageRequest, sessionId?: string) {
      return primaryMessageResponseSchema.parse(await request(sessionPath(sessionId) + '/messages', { method: 'POST', body }))
    },
    async threadSource(id: string, byMessage = false, signal?: AbortSignal) {
      const path = byMessage ? 'task-threads/source/' + encodeURIComponent(id) : sessionPath(id) + '/source'
      return taskSourceSchema.parse(await request(path, { signal }))
    },
    async threadSourceTitle(id: string) {
      return taskSourceTitleSchema.parse(await request('task-threads/source/' + encodeURIComponent(id) + '?title=1'))
    },
    async createThread(body: TaskThreadCreate) {
      const response = await request('task-threads', { method: 'POST', body })
      if (typeof response !== 'object' || response === null || !('taskThread' in response)) throw new Error('网关响应无效')
      const { taskThread, ...admitted } = response
      return { ...primaryMessageResponseSchema.parse(admitted), taskThread: taskThreadSchema.parse(taskThread) }
    },
    async taskAction(id: string, expectedGeneration: number, instruction?: string, sessionId?: string) {
      const action = instruction === undefined ? 'cancel' : 'steer'
      await request(sessionPath(sessionId) + '/turns/' + encodeURIComponent(id) + '/' + action, {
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
      return memoryStateSchema.parse(await request('memory?format=items', { signal }))
    },
    async forgetMemory(id: string) {
      return memoryStateSchema.parse(await request('memory/items/' + encodeURIComponent(id), { method: 'DELETE' }))
    },
    async resolve(id: string, decision: PermissionDecision) {
      return permissionRequestSchema.parse(await request('permissions/' + encodeURIComponent(id) + '/resolve',
        { method: 'POST', body: decision }))
    },
  }
}

export type GatewayApi = ReturnType<typeof createGatewayApi>
