import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReminderSchema, updateReminderSchema } from '@hachimi/protocol'
import type { CronJob } from '@hachimi/protocol'
import type { Gateway } from '../services/gateway.ts'
import { sendLocalizedError } from './http-i18n.ts'
import { readJson, sendJson } from './json.ts'

function isV2Request(request: IncomingMessage) {
  const url = new URL(request.url ?? '/api/reminders', 'http://localhost')
  return url.searchParams.get('v') === '2' || request.headers['x-hachimi-reminders-version'] === '2'
}

function projectReminder(job: CronJob, v2: boolean): CronJob {
  if (v2) return job
  const { status: _status, scheduledAtMs: _scheduledAtMs, canToggle: _canToggle, ...legacy } = job
  return legacy
}

export async function reminderRoute(request: IncomingMessage, response: ServerResponse, reminders: Gateway['reminders'], id?: string) {
  const { method } = request
  const v2 = isV2Request(request)
  if (method === 'GET' && id === undefined) {
    return sendJson(response, 200, { reminders: reminders.list().map((job) => projectReminder(job, v2)) })
  }
  if (method === 'DELETE' && id !== undefined && reminders.delete(id)) return sendJson(response, 204)
  const create = method === 'POST' && id === undefined
  const result = create ? reminders.create(await readJson(request, createReminderSchema))
    : method === 'PATCH' && id !== undefined ? reminders.update(id, await readJson(request, updateReminderSchema)) : undefined
  if (result?.result === 'saved') return sendJson(response, create ? 201 : 200, projectReminder(result.job, v2))
  if (result?.result === 'invalid') return sendLocalizedError(request, response, 400, 'Cron 表达式或 IANA 时区无效')
  sendLocalizedError(request, response, 404, '资源不存在')
}
