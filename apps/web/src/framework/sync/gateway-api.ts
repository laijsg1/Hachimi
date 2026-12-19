import {
  commandWaitListSchema, type CommandWaitAction, cardRespondResponseSchema, cronJobSchema, desktopCapabilitiesSchema, desktopFocusResponseSchema,
  desktopResumeResponseSchema, desktopTicketV2ResponseSchema, desktopViewFocusResponseSchema, desktopViewsResponseSchema, desktopWaitsResponseSchema,
  memoryStateSchema, messageV2Schema, modelCapabilitiesResponseSchema, permissionRequestSchema,
  primaryBootstrapSchema, primaryMessageResponseSchema, taskPanelResponseSchema, sessionConfigSchema,
  turnV2Schema, uploadedAttachmentSchema, v2CapabilitiesSchema, wsTicketSchema, taskSourceSchema,
  taskSourceTitleSchema, taskThreadBootstrapSchema, taskThreadItemsResponseSchema, taskThreadSchema,
} from '@hachimi/protocol'
import type {
  CardRespondRequest, DesktopCancelWaitRequest, DesktopFocusRequest, DesktopMode, DesktopResumeRequest, DesktopTicketRequest, DesktopViewFocusRequest, PermissionDecision,
  PrimaryBootstrap, PrimaryMessageRequest, SessionConfigPatch,
  TaskThread, TaskThreadCompactRequest, TaskThreadCreate, TaskThreadItemsResponse, TaskThreadMessageRequest, TaskThreadStartRequest,
} from '@hachimi/protocol'
import { t } from '../i18n/index.ts'
import { automationApi } from './automation-api.ts'
import { appsApi } from './apps-api.ts'
import { vaultApi } from './vault-api.ts'
import { voiceApi } from './voice-api.ts'
import { createGatewayTransport, GatewayError } from './gateway-transport.ts'

export { GatewayError } from './gateway-transport.ts'

function readList<T>(response: unknown, key: string, schema: { parse: (input: unknown) => T }) {
  if (typeof response !== 'object' || response === null) throw new Error(t('errors.invalidGatewayResponse'))
  const values: unknown = Reflect.get(response, key)
  if (!Array.isArray(values)) throw new Error(t('errors.invalidGatewayList'))
  return values.map((value: unknown) => schema.parse(value))
}

function sessionPath(sessionId?: string) {
  return sessionId ? 'task-threads/' + encodeURIComponent(sessionId) : 'primary'
}

export const taskThreadFlags = {
  taskThreads: '1', taskThreadsV2: '1', taskThreadsV3: '1', taskThreadsV4: '1', taskThreadsV5: '1', taskThreadsV6: '1', taskThreadsV7: '1', taskThreadsV8: '1',
}
const threadQuery = new URLSearchParams(taskThreadFlags).toString()

export const messagePageSize = 100
export const historyPageSize = 50
export const taskPageSize = 20
export const itemsPageSize = 100

export function createGatewayApi(serverUrl: string, bearerToken: string, signal: AbortSignal, onUnauthorized?: () => void) {
  const { request, transport } = createGatewayTransport(serverUrl, bearerToken, signal, onUnauthorized)

  return {
    apps: appsApi(request),
    automation: automationApi(request),
    vault: vaultApi(request),
    voice: voiceApi(request),
    async commandWaits() {
      return commandWaitListSchema.parse(await request('primary/waits')).waits
    },
    async resolveCommandWait(body: CommandWaitAction) {
      await request('primary/waits', { method: 'POST', body })
    },
    async capabilities() {
      return v2CapabilitiesSchema.parse(await request('v2/capabilities?waitForModels=0&memoryConsolidationV1=1', { timeoutMs: 20_000 }))
    },
    async modelCapabilities() {
      return modelCapabilitiesResponseSchema.parse(await request('v2/model-capabilities'))
    },
    async desktopTicket(mode: DesktopMode, deviceId: string) {
      return wsTicketSchema.parse(await request('desktop/ticket', { method: 'POST', body: { mode, deviceId } }))
    },
    async desktopViews() {
      return desktopViewsResponseSchema.parse(await request('desktop/views'))
    },
    async desktopCapabilities(signal?: AbortSignal) {
      try {
        return desktopCapabilitiesSchema.parse(await request('desktop/capabilities', { signal }))
      } catch (error) {
        if (error instanceof GatewayError && error.status === 404) {
          return { transport: 'vnc' as const, nativeWindowSupported: false, browserMode: 'external' as const }
        }
        throw error
      }
    },
    async desktopWaits(signal?: AbortSignal) {
      return desktopWaitsResponseSchema.parse(await request('desktop/waits', { signal }))
    },
    async desktopTicketV2(params: Omit<DesktopTicketRequest, 'protocol'>) {
      return desktopTicketV2ResponseSchema.parse(await request('desktop/ticket', { method: 'POST', body: { ...params, protocol: 2 } }))
    },
    async desktopFocus(params: DesktopFocusRequest) {
      return desktopFocusResponseSchema.parse(await request('desktop/focus', { method: 'POST', body: params }))
    },
    async desktopViewFocus(params: DesktopViewFocusRequest) {
      return desktopViewFocusResponseSchema.parse(await request('desktop/view-focus', { method: 'POST', body: params }))
    },
    async releaseDesktop(deviceId: string, leaseId?: number, resumeWaitId?: string) {
      const body: { deviceId: string; leaseId?: number; resumeWaitId?: string } = { deviceId, leaseId }
      if (resumeWaitId !== undefined) body.resumeWaitId = resumeWaitId
      const response = await request('desktop/release', { method: 'POST', body })
      if (resumeWaitId !== undefined) return desktopResumeResponseSchema.parse(response)
    },
    async resumeDesktop(params: DesktopResumeRequest) {
      return desktopResumeResponseSchema.parse(await request('desktop/resume', { method: 'POST', body: params }))
    },
    async cancelDesktopWait(params: DesktopCancelWaitRequest) {
      await request('desktop/waits/cancel', { method: 'POST', body: params })
    },
    async registerPushToken(token: string) {
      await request('push-tokens', { method: 'POST', body: { token } })
    },
    async deletePushToken(token: string) {
      await request('push-tokens/' + encodeURIComponent(token), { method: 'DELETE' })
    },
    async reminders() {
      return readList(await request('reminders?v=2'), 'reminders', cronJobSchema)
    },
    async attachment(path: string, signal?: AbortSignal, preview = false) {
      const prefix = ['/api/attachments/', '/api/workspace/files/', '/api/reports/'].find((prefix) => path.startsWith(prefix))
      const name = prefix && decodeURIComponent(path.slice(prefix.length))
      if (!prefix || !name || name === '.' || name === '..' || /[/\\]/u.test(name)) throw new Error(t('errors.invalidAttachmentUrl'))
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
    async bootstrap(sessionId?: string): Promise<PrimaryBootstrap & {
      taskThread?: TaskThread
      threadItems?: TaskThreadItemsResponse
      threadItemsError?: true
    }> {
      const tail = '/bootstrap?limit=' + historyPageSize + '&taskLimit=' + taskPageSize
      const response = await request(sessionPath(sessionId) + tail + '&' + threadQuery)
      if (!sessionId) return primaryBootstrapSchema.parse(response)
      if (typeof response !== 'object' || response === null || !('threadItems' in response)) {
        return taskThreadBootstrapSchema.parse(response)
      }
      // Validate threadItems independently so malformed items payload never breaks chat bootstrap or triggers WS reconnect.
      const { threadItems: rawThreadItems, ...basePayload } = response as Record<string, unknown>
      const parsedBase = taskThreadBootstrapSchema.parse(basePayload)
      if (rawThreadItems === undefined) return parsedBase
      const parsedItems = taskThreadItemsResponseSchema.safeParse(rawThreadItems)
      return parsedItems.success
        ? { ...parsedBase, threadItems: parsedItems.data }
        : { ...parsedBase, threadItemsError: true }
    },
    async threadItems(sessionId: string, direction?: 'after' | 'before', seq?: number, limit = itemsPageSize) {
      const params = new URLSearchParams({ limit: String(limit) })
      if (direction && seq !== undefined) params.set(direction + '_seq', String(seq))
      const response = await request(sessionPath(sessionId) + '/items?' + params.toString())
      return taskThreadItemsResponseSchema.parse(response)
    },
    async messages(direction: 'after' | 'before', seq: number, limit: number, sessionId?: string) {
      const query = direction + '_seq=' + seq + '&limit=' + limit
      const response = await request(sessionPath(sessionId) + '/messages?' + query + '&' + threadQuery)
      return readList(response, 'messages', messageV2Schema)
    },
    async taskPanel(offset: number, signal?: AbortSignal, sessionId?: string) {
      return taskPanelResponseSchema.parse(await request(sessionPath(sessionId) + '/tasks?view=panel&limit=' + taskPageSize + '&offset=' + offset, { signal }))
    },
    async send(body: PrimaryMessageRequest | TaskThreadMessageRequest, sessionId?: string) {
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
      const response = await request('task-threads?' + threadQuery, { method: 'POST', body })
      if (typeof response !== 'object' || response === null || !('taskThread' in response)
        || !('message' in response) || !('turn' in response)) throw new Error(t('errors.invalidGatewayResponse'))
      const { taskThread, message, turn, ...extra } = response as { taskThread: unknown; message: unknown; turn: unknown }
      if (Object.keys(extra).length > 0) throw new Error(t('errors.invalidGatewayResponse'))
      return {
        taskThread: taskThreadSchema.parse(taskThread),
        message: message === null ? null : messageV2Schema.parse(message),
        turn: turn === null ? null : turnV2Schema.parse(turn),
      }
    },
    async patchThreadConfig(sessionId: string, body: SessionConfigPatch) {
      const response = await request(sessionPath(sessionId) + '/config', { method: 'PATCH', body })
      if (typeof response !== 'object' || response === null || !('taskThread' in response)) throw new Error(t('errors.invalidGatewayResponse'))
      return taskThreadSchema.parse(response.taskThread)
    },
    async startThread(sessionId: string, body: TaskThreadStartRequest = {}) {
      const response = await request(sessionPath(sessionId) + '/start', { method: 'POST', body })
      if (typeof response !== 'object' || response === null || !('taskThread' in response)) throw new Error(t('errors.invalidGatewayResponse'))
      const { taskThread, message, turn } = response as { taskThread: unknown; message?: unknown; turn?: unknown }
      return {
        taskThread: taskThreadSchema.parse(taskThread),
        message: message ? messageV2Schema.parse(message) : null,
        turn: turn ? turnV2Schema.parse(turn) : null,
      }
    },
    async dismissThread(sessionId: string) {
      const response = await request(sessionPath(sessionId) + '/dismiss', { method: 'POST', body: {} })
      if (typeof response !== 'object' || response === null || !('taskThread' in response)) throw new Error(t('errors.invalidGatewayResponse'))
      return taskThreadSchema.parse(response.taskThread)
    },
    async compactThread(sessionId: string, body: TaskThreadCompactRequest) {
      return primaryMessageResponseSchema.parse(await request(sessionPath(sessionId) + '/compact', { method: 'POST', body }))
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
      return memoryStateSchema.parse(await request('memory?format=items&memoryV2=1', { signal }))
    },
    async consolidateMemory() {
      const response = await request('memory/consolidate', { method: 'POST', timeoutMs: 300_000 })
      if (!response || typeof response !== 'object' || !('memory' in response) || !('result' in response)
        || !response.result || typeof response.result !== 'object' || !('dream' in response.result)) {
        throw new Error(t('errors.invalidGatewayResponse'))
      }
      return { memory: memoryStateSchema.parse(response.memory), completed: typeof response.result.dream === 'number' }
    },
    async forgetMemory(id: string) {
      return memoryStateSchema.parse(await request('memory/items/' + encodeURIComponent(id) + '?memoryV2=1', { method: 'DELETE' }))
    },
    async resolve(id: string, decision: PermissionDecision) {
      return permissionRequestSchema.parse(await request('permissions/' + encodeURIComponent(id) + '/resolve',
        { method: 'POST', body: decision }))
    },
    async respondCard(body: CardRespondRequest) {
      return cardRespondResponseSchema.parse(await request('cards/respond', { method: 'POST', body }))
    },
  }
}

export type GatewayApi = ReturnType<typeof createGatewayApi>
