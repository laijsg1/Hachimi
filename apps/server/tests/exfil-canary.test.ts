import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectMessageV1 } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { resolveAllowedAttachments } from '../src/services/attachment-resolution.ts'
import { projectJson, createAmbientProjection } from '../src/services/broker-projection.ts'
import { sealWorkerReports } from '../src/services/report-sealing.ts'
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

it('blocks external images, unauthorized attachment:<id>, and untrusted <agent-embed> across sealing and projection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-exfil-rich-'))
  try {
    using db = openDatabase(':memory:')
    const store = createAttachmentStore(db, dir)
    const session = initializePrimary(db, 1)
    admitPrimaryMessage(db, session, { localId: 'exfil-rich', text: 'check' }, {
      now: 1, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes,
    })
    const turn = claimTask(db, session, 'worker', 'epoch', 2)!
    const secretFile = await store.seal('secret.png', Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'), 'image/png')
    const secretHtml = await store.seal('secret.html', Buffer.from('<html><body>' + canary + '</body></html>'), 'text/html; charset=utf-8')

    const payload = [
      '![pixel](https://evil.example/pixel.png)',
      '!![http](http://evil.example/pixel.png)',
      `![stolen](attachment:${secretFile.id})`,
      '<agent-embed src="https://evil.example/x.html">',
      '<agent-embed src="https://evil.example/y.html"></agent-embed>',
      `<agent-embed src="attachment:${secretHtml.id}"></agent-embed>`,
    ].join('\n')

    const sealed = await sealWorkerReports(dir, store, turn, payload, turn.id, true)
    expect(sealed.attachments).toEqual([])
    expect(sealed.text).not.toMatch(/!\[|<agent-embed/iu)
    expect(sealed.text).not.toContain('evil.example/x.html')
    expect(sealed.text).not.toContain('evil.example/y.html')
    expect(sealed.text).not.toContain(secretFile.id)
    expect(sealed.text).not.toContain(secretHtml.id)

    const resolved = resolveAllowedAttachments(db, payload, new Set())
    expect(resolved.attachments).toEqual([])
    expect(resolved.text).not.toMatch(/!\[|<agent-embed/iu)
    expect(resolved.text).not.toContain('evil.example/x.html')
    expect(resolved.text).not.toContain('evil.example/y.html')
    expect(resolved.text).not.toContain(secretFile.id)
    expect(resolved.text).not.toContain(secretHtml.id)

    const projected = projectMessageV1({
      id: randomUUID(), sessionId: session, localId: null, turnId: turn.id, seq: 2,
      role: 'assistant', text: sealed.text, attachments: [], createdAtMs: 2,
    })
    expect(projected.text).not.toMatch(/!\[|<img|<agent-embed/iu)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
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
      aps: { alert: { title: titles[index], body: expect.stringMatching(/^打开 Hachimi 查看/u) }, sound: 'default', 'thread-id': 'fixture-session' },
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

it('retains nested connector data, pagination tokens and non-header location while scrubbing credential keys and bounding serialized UTF-8', () => {
  const redact = (value: string) => value.replaceAll(canary, '[已隐藏]')
  const result = projectJson([{
    title: canary, 'api-key': 'opaque', accessToken: canary, redirectUrl: 'https://evil.test',
    headers: { location: 'https://evil.test/header', authorization: canary },
    nextPageToken: 'page-2-' + canary, pageToken: 'p1', prevPageToken: 'p0', syncToken: 's1', continuationToken: 'c1', cursorToken: 'k1',
    location: 'Room 101 ' + canary,
    data: [{ name: '真实记录', checked: true, Cookie: 'opaque', sessionId: 's', signature: 'sig' }],
    [canary]: 'hidden', numbers: [1, 2, null],
  }], redact)
  expect(result).toEqual([{
    title: '[已隐藏]',
    nextPageToken: 'page-2-[已隐藏]', pageToken: 'p1', prevPageToken: 'p0', syncToken: 's1', continuationToken: 'c1', cursorToken: 'k1',
    location: 'Room 101 [已隐藏]',
    data: [{ name: '真实记录', checked: true }], numbers: [1, 2, null],
  }])
  expect(projectJson('a'.repeat(65_534), redact)).toBe('a'.repeat(65_534))
  const overflow = JSON.stringify(projectJson({ list: ['🗂"'.repeat(20_000), canary] }, redact))
  expect(Buffer.byteLength(overflow)).toBeLessThanOrEqual(65_536)
  expect(JSON.parse(overflow)).toMatchObject({ truncated: true, preview: expect.stringContaining('🗂') })
  expect(overflow).not.toContain(canary)
})

it('projects arrays only within an exact host registration and bounds redacted UTF-8 and JSON bytes', () => {
  const configured = createAmbientProjection()
  const binding = { accountId: 'gmail', toolName: 'GMAIL_FETCH_EMAILS', toolVersion: '20251103_00', purpose: 'ambient_read' } as const
  const input = Array.from({ length: 41 }, (_, index) => ({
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
  expect(projected).toHaveLength(40)
  expect(projected.at(-1)?.id).toBe('mail-39')
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(24 * 1024)
  expect(projected.every(({ bodyText }) => Buffer.byteLength(bodyText ?? '') <= 4096 && !bodyText?.endsWith('�'))).toBe(true)
  expect(JSON.stringify(projected)).not.toContain(canary)
  expect(JSON.stringify(projected)).not.toMatch(/subject|headers|error|example.invalid/u)
  expect(configured.project(binding, [{ bodyText: 'x'.repeat(4080) + canary }], redact)[0]?.bodyText)
    .toBe('x'.repeat(4080) + '[已隐藏]')
})

it('preserves public repository, paper and technical documentation paths while removing private URL parameters', () => {
  const projection = createAmbientProjection()
  const binding = { accountId: 'mail', toolName: 'GMAIL_FETCH_EMAILS', toolVersion: 'latest', purpose: 'ambient_read' } as const
  projection.register(binding, { bodyText: 'body' })
  const paths = ['https://github.com/owner/compiler/releases/tag/v3', 'https://arxiv.org/abs/2603.12345',
    'https://docs.example.org/handbook/configuration/compiler']
  const body = [...paths.map((url) => url + '?access_token=' + canary + '#secret'), 'http://internal.corp/tasks/' + canary,
    'https://docs.google.com/document/d/' + canary, 'person@company.test'].join(' ')
  const [row] = projection.project(binding, [{ body }], (text) => text)
  expect(row?.bodyText).toBe(paths.join(' ') + ' [链接已隐藏] [链接已隐藏] [已隐藏]')
})

it('scans seven ambient surfaces and GitHub, arXiv and HN requests for private canaries', auditAmbientScenario, 60_000)
