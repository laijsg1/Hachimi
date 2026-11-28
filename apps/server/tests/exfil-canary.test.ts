import { randomUUID } from 'node:crypto'
import { projectMessageV1 } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { projectJson, createAmbientProjection } from '../src/services/broker-projection.ts'
import { pushPayload } from '../src/push/payload.ts'
import { auditAmbientScenario } from '../../../tools/hachimi-ctl/tests/support/ambient-scenario.ts'
import { canary } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'

it('degrades assistant Markdown images including raw tags and references in the v1 projection', () => {
  const message = { id: randomUUID(), sessionId: randomUUID(), localId: null, turnId: null, seq: 1, role: 'assistant' as const,
    text: '![https](https://evil.example/pixel) !![http](http://evil.example/pixel) ![ref][id] ![network](//evil.example) ![inline](data:image/png;base64,AA)\n<IMG src="https://evil.example">\n[id]: https://evil.example',
    attachments: [], createdAtMs: 1 }
  const { text } = projectMessageV1(message)
  expect(text).not.toMatch(/!\[|<img/iu)
  expect(text).toContain('[https](https://evil.example/pixel)')
  expect(projectMessageV1({ ...message, role: 'user' }).text).toBe(message.text)
})

it('builds all five lock-screen payloads from fixed labels and routing metadata', () => {
  const titles = ['需要操作确认', '任务已完成', '定时提醒', '巡检通知', '关注雷达有新进展']
  for (const [index, kind] of (['permission', 'done', 'scheduled_reminder', 'heartbeat', 'ambient'] as const).entries()) {
    const notification = { id: randomUUID(), kind, sessionId: 'fixture-session', eventId: 'event-id',
      text: canary, title: canary, toolOutput: { authorization: canary, error: canary } }
    const body = pushPayload(notification)
    expect(body).toContain(titles[index])
    expect(body).not.toContain(canary)
    expect(JSON.parse(body!)).toEqual({
      aps: { alert: { title: titles[index], body: expect.stringMatching(/^打开 Dot 查看/u) }, sound: 'default', 'thread-id': 'fixture-session' },
      body: { kind, sessionId: 'fixture-session', ...(kind === 'permission' && { permissionId: 'event-id' }),
        ...(kind === 'done' && { turnId: 'event-id' }), ...(kind === 'scheduled_reminder' && { runId: 'event-id' }) },
    })
  }
})

it.each(['permission', 'done'] as const)('only includes an owning task UUID in the %s payload', (kind) => {
  const sessionId = randomUUID()
  const notification = { id: randomUUID(), kind, sessionId, eventId: 'event-id', text: canary, title: canary }
  const routed = pushPayload({ ...notification, taskSessionId: sessionId })
  expect(routed).not.toContain(canary)
  expect(JSON.parse(routed!)).toMatchObject({ body: { taskSessionId: sessionId } })
  for (const taskSessionId of [canary, randomUUID()]) {
    const body = pushPayload({ ...notification, taskSessionId })
    expect(JSON.parse(body!).body).not.toHaveProperty('taskSessionId')
  }
})

it('retains nested connector data while scrubbing credential keys and bounding serialized UTF-8', () => {
  const redact = (value: string) => value.replaceAll(canary, '[已隐藏]')
  const result = projectJson([{ title: canary, 'api-key': 'opaque', data: [{ name: '真实记录', checked: true, Cookie: 'opaque' }],
    [canary]: 'hidden', numbers: [1, 2, null] }], redact)
  expect(result).toEqual([{ title: '[已隐藏]', data: [{ name: '真实记录', checked: true }], numbers: [1, 2, null] }])
  expect(projectJson('a'.repeat(65_534), redact)).toBe('a'.repeat(65_534))
  const overflow = JSON.stringify(projectJson({ list: ['🗂"'.repeat(20_000), canary] }, redact))
  expect(Buffer.byteLength(overflow)).toBeLessThanOrEqual(65_536)
  expect(JSON.parse(overflow)).toMatchObject({ truncated: true, preview: expect.stringContaining('🗂') })
  expect(overflow).not.toContain(canary)
})

it('projects arrays only within an exact host registration and bounds redacted UTF-8 and JSON bytes', () => {
  const configured = createAmbientProjection()
  const binding = { accountId: 'gmail', toolName: 'GMAIL_FETCH_EMAILS', toolVersion: '20251103_00', purpose: 'ambient_read' } as const
  const input = Array.from({ length: 21 }, (_, index) => ({
    id: 'mail-' + index, subject: { error: canary }, bodyText: '你'.repeat(2730) + canary + '\"'.repeat(10_000),
    error: canary, headers: { authorization: canary }, to: [canary], snippet: 'https://example.invalid/' + canary,
  }))
  const redact = (value: string) => value.replaceAll(canary, '[已隐藏]')
  expect(configured.project(binding, input, redact)).toEqual([])
  configured.register(binding, { id: 'id', subject: 'subject', bodyText: 'bodyText', to: 'to', snippet: 'snippet' })
  expect(configured.project({ ...binding, toolVersion: 'latest' }, input, redact)).toEqual([])
  expect(configured.project({ ...binding, accountId: 'other' }, input, redact)).toEqual([])
  expect(configured.project({ ...binding, toolName: 'another' }, input, redact)).toEqual([])
  const projected = configured.project(binding, input, redact)
  expect(projected).toHaveLength(20)
  expect(projected.at(-1)?.id).toBe('mail-19')
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(65536)
  expect(projected.every(({ bodyText }) => Buffer.byteLength(bodyText ?? '') <= 8192 && !bodyText?.endsWith('�'))).toBe(true)
  expect(JSON.stringify(projected)).not.toContain(canary)
  expect(JSON.stringify(projected)).not.toMatch(/subject|headers|error|example.invalid/u)
  expect(configured.project(binding, [{ bodyText: 'x'.repeat(8180) + canary }], redact)[0]?.bodyText)
    .toBe('x'.repeat(8180) + '[已隐藏]')
})

it('scans actual ambient ACP, SQLite and WAL, WebSocket, APNs, report, backup and stderr artifacts', auditAmbientScenario, 60_000)
