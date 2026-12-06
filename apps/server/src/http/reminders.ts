import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReminderSchema, updateReminderSchema } from '@hachimi/protocol'
import type { Gateway } from '../services/gateway.ts'
import { sendLocalizedError } from './http-i18n.ts'
import { readJson, sendJson } from './json.ts'

export async function reminderRoute(request: IncomingMessage, response: ServerResponse, reminders: Gateway['reminders'], id?: string) {
  const { method } = request
  if (method === 'GET' && id === undefined) return sendJson(response, 200, { reminders: reminders.list() })
  if (method === 'DELETE' && id !== undefined && reminders.delete(id)) return sendJson(response, 204)
  const create = method === 'POST' && id === undefined
  const result = create ? reminders.create(await readJson(request, createReminderSchema))
    : method === 'PATCH' && id !== undefined ? reminders.update(id, await readJson(request, updateReminderSchema)) : undefined
  if (result?.result === 'saved') return sendJson(response, create ? 201 : 200, result.job)
  if (result?.result === 'invalid') return sendLocalizedError(request, response, 400, 'Cron 表达式或 IANA 时区无效')
  sendLocalizedError(request, response, 404, '资源不存在')
}
