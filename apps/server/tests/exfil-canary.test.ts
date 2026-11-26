import { randomUUID } from 'node:crypto'
import { projectMessageV1 } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { projectFields, outputFields } from '../src/services/broker-projection.ts'
import { pushPayload } from '../src/push/payload.ts'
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

it('builds all four lock-screen payloads from fixed labels and routing metadata', () => {
  const titles = ['需要操作确认', '任务已完成', '定时提醒', '巡检通知']
  for (const [index, kind] of (['permission', 'done', 'scheduled_reminder', 'heartbeat'] as const).entries()) {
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

it('projects scalar fields by name and type, dropping credentials and unlisted content', () => {
  const policy = outputFields({ properties: {
    title: { type: 'string' }, succeeded: { type: 'boolean' }, token: { type: 'string' }, raw: { type: 'object' },
  } })
  expect(projectFields(policy, { title: canary, succeeded: 'true', token: canary, raw: { title: canary }, extra: canary },
    (value) => value.replaceAll(canary, '[已隐藏]'))).toEqual({ title: '[已隐藏]' })
})
