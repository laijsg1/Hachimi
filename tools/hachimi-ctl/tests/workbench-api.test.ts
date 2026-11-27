import { once } from 'node:events'
import { createConnection } from 'node:net'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { capabilitiesSchema, memoryStateSchema, messageSchema, uploadedAttachmentSchema } from '@hachimi/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

let fixture: Awaited<ReturnType<typeof workbenchFixture>>
beforeEach(async () => { fixture = await workbenchFixture() })
afterEach(async () => { await fixture.close() })
const poll = { timeout: 7000 }

function upload(body: Uint8Array | string, type = 'text/plain', name = 'file.txt', authorized = true) {
  return fetch(fixture.url() + '/api/attachments', {
    method: 'POST', headers: { ...(authorized && fixture.headers), 'content-type': type, 'x-file-name': name },
    body: typeof body === 'string' ? body : Buffer.from(body),
  })
}
const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR7sAAAAASUVORK5CYII=', 'base64')

it('keeps v1 replay contiguous and opening text deduplicated after a disconnect during work', async () => {
  await fixture.start({ steps: [gate('late-work'), chunk('好的，我先帮你处理一下。'), { type: 'update', update: {
    sessionUpdate: 'tool_call', kind: 'read', toolCallId: 'read', status: 'completed',
  } }, { type: 'antigravity_amp_glitch', text: '真正结果' }] })
  const v1 = await fixture.socket()
  const v2 = await fixture.socket(2)
  const { session } = await fixture.bootstrap()
  expect(capabilitiesSchema.parse(await (await fixture.api('capabilities')).json())).toEqual({ desktopEnabled: false })
  const p = await fixture.send('once', 'start')
  await expect.poll(() => v1.frames.filter(({ type }) => type === 'message.created').length, poll).toBe(2)
  const worker = await fixture.workerFor(p.turn.id)
  expect(v2.frames).toContainEqual(expect.objectContaining({ version: 2, type: 'task.updated', task: expect.objectContaining({ id: worker.id }) }))
  await v1.close()
  await fixture.release('late-work')
  await expect.poll(async () => (await fixture.workerFor(p.turn.id)).executionStatus, poll).toBe('completed')
  const reconnect = await fixture.socket(1)
  const page = await fixture.api('sessions/' + session.id + '/messages?after_seq=0')
  const body: { messages: unknown } = await page.json()
  const messages = messageSchema.array().parse(body.messages)
  expect(messages.map(({ seq }) => seq)).toEqual([1, 2, 3])
  expect(messages.map(({ text }) => text)).toEqual(['start', '好的，我先帮你处理一下。', '真正结果'])
  expect(v1.invalid).toEqual([])
  expect(v2.invalid).toEqual([])
  expect(reconnect.invalid).toEqual([])
  const cancelled = await fixture.api('sessions/' + session.id + '/cancel', 'POST')
  expect(cancelled.status).toBe(409)
  expect(await cancelled.json()).toEqual({ error: '请升级客户端并指定要停止的任务' })
}, 15000)

it('migrates only custom memory, rejects a stale same-document patch and retains an empty document on restart', async () => {
  const workspace = fixture.isolation.workspace
  await mkdir(join(workspace, 'memory'))
  await writeFile(join(workspace, 'SOUL.md'), 'Custom soul')
  await writeFile(join(workspace, 'USER.md'), await readFile(
    new URL('../../../apps/server/src/proactive/templates/USER.md', import.meta.url),
  ))
  await writeFile(join(workspace, 'memory', 'MEMORY.md'), 'Old external memory')
  await fixture.start({ steps: [] })
  const ws = await fixture.socket(2)
  const read = async () => memoryStateSchema.parse(await (await fixture.api('memory')).json())
  const initial = await read()
  expect(initial.docs.map(({ key, content }) => [key, content])).toEqual([
    ['soul', 'Custom soul'], ['user', ''], ['memory', 'Old external memory'],
  ])
  const patches = await Promise.all(['', 'competing edit'].map((content) =>
    fixture.api('memory/memory', 'PATCH', { content, expectedRevision: 1 })))
  expect(patches.map(({ status }) => status).sort()).toEqual([200, 409])
  let memory = await read()
  expect(memory.revision).toBe(2)
  if (memory.docs[2]?.content) {
    expect((await fixture.api('memory/memory', 'PATCH', { content: '', expectedRevision: 2 })).status).toBe(200)
    memory = await read()
  }
  await expect.poll(() => ws.frames.some(({ type }) => type === 'memory.updated'), poll).toBe(true)
  await fixture.stop()
  await writeFile(join(workspace, 'memory', 'MEMORY.md'), 'Do not import this again')
  await fixture.start()
  expect(await read()).toEqual(memory)
  expect(memory.docs[2]?.content).toBe('')
}, 15000)

it('sniffs and binds image and multipart text in pure-attachment messages, then rejects a localId payload change', async () => {
  await fixture.start({ steps: [{ type: 'assert_blocks', image: 1, embeddedText: 1 }, chunk('Read both blocks')] })
  const form = new FormData()
  form.append('file', new File(['# embedded'], 'note.md', { type: 'text/markdown' }))
  const sent = await fetch(fixture.url() + '/api/attachments', { method: 'POST', headers: fixture.headers, body: form })
  expect(sent.status).toBe(200)
  const text = uploadedAttachmentSchema.parse(await sent.json())
  expect(text).toMatchObject({ origin: 'upload', mediaType: 'text/markdown', name: 'note.md' })
  const response = await upload(tinyPng, 'application/octet-stream', 'image.png')
  const image = uploadedAttachmentSchema.parse(await response.json())
  expect(image).toMatchObject({ mediaType: 'image/png', width: 1, height: 1 })
  const ids = [image.id, text.id]
  const original = await fixture.send('pure', undefined, ids)
  const replay = await fixture.send('pure', '', ids)
  expect(replay.turn.id).toBe(original.turn.id)
  expect((await fixture.api('primary/messages', 'POST', { localId: 'pure', text: 'changed', attachmentIds: ids })).status).toBe(409)
  expect((await fixture.api('primary/messages', 'POST', { localId: 'different', attachmentIds: ids })).status).toBe(409)
  expect((await fixture.api('primary/messages', 'POST', { localId: 'empty', text: ' ' })).status).toBe(400)
  const mime = await fetch(fixture.url() + image.url, { headers: fixture.headers })
  expect(mime.headers.get('cache-control')).toBe('no-store')
  expect(mime.headers.get('x-content-type-options')).toBe('nosniff')
  expect(Buffer.from(await mime.arrayBuffer())).toEqual(tinyPng)
  expect((await fetch(fixture.url() + image.url)).status).toBe(401)
  await expect.poll(async () => (await fixture.workerFor(original.turn.id)).executionStatus, poll).toBe('completed')
  expect((await fixture.bootstrap()).tailMessages).toContainEqual(expect.objectContaining({ text: 'Read both blocks' }))
}, 15000)

it('enforces request, in-flight, file, disk and encoded-message budgets and releases an aborted reservation', async () => {
  await fixture.start({ steps: [] }, { uploadQuotaBytes: 10 * 1024 ** 2 })
  expect((await upload('data', 'text/plain', 'unauthorized.txt', false)).status).toBe(401)
  expect((await upload('%PDF-1.7', 'application/octet-stream')).status).toBe(415)
  expect((await upload('invalid json', 'application/json')).status).toBe(415)
  expect((await upload(Buffer.alloc(4 * 1024 ** 2 + 1))).status).toBe(413)
  expect((await upload(Buffer.alloc(256 * 1024 + 1, 65))).status).toBe(413)
  expect((await upload('invalid', 'image/png')).status).toBe(415)
  const oversized = Buffer.from(tinyPng)
  oversized.writeUInt32BE(9000, 16)
  expect((await upload(oversized, 'image/png')).status).toBe(413)
  oversized.writeUInt32BE(8000, 16)
  oversized.writeUInt32BE(8000, 20)
  expect((await upload(oversized, 'image/png')).status).toBe(413)
  const endpoint = new URL(fixture.url())
  const pending = await Promise.all(Array.from({ length: 4 }, async () => {
    const sender = createConnection({ host: endpoint.hostname, port: Number(endpoint.port) })
    await once(sender, 'connect')
    sender.on('error', () => undefined)
    const continuing = once(sender, 'data')
    sender.write([
      'POST /api/attachments HTTP/1.1', 'Host: ' + endpoint.host, 'Authorization: ' + fixture.headers.authorization,
      'Expect: 100-continue', 'Content-Type: text/plain', 'X-File-Name: partial.txt', 'Content-Length: 500', '', '',
    ].join('\r\n'))
    const [status] = await continuing
    expect(String(status)).toMatch(/^HTTP\/1\.1 100 Continue/u)
    sender.write('first part')
    return sender
  }))
  try {
    await expect.poll(async () => (await upload('confirm in-flight cap')).status, poll).toBe(429)
    pending[0]?.destroy()
    await expect.poll(async () => (await upload('confirm abort release')).status, poll).toBe(200)
  } finally {
    for (const sender of pending) sender.destroy()
  }
  const bytes = Buffer.concat([tinyPng, Buffer.alloc(3 * 1024 ** 2 - tinyPng.length)])
  const ids: string[] = []
  for (let index = 0; index < 3; index += 1) {
    const committed = await upload(bytes, 'image/png')
    expect(committed.status).toBe(200)
    ids.push(uploadedAttachmentSchema.parse(await committed.json()).id)
  }
  expect((await fixture.api('primary/messages', 'POST', { localId: 'too-many-bytes', attachmentIds: ids })).status).toBe(413)
  expect((await fixture.api('primary/messages', 'POST', { localId: 'too-many-files', attachmentIds: [...ids, 'fourth'] })).status).toBe(400)
  expect((await upload(bytes, 'image/png')).status).toBe(507)
}, 15000)

it('persists model, thought-level and usage negotiated from actual ACP replies at turn boundaries', async () => {
  await fixture.start({ steps: [chunk('Response')], usage: true })
  const first = await fixture.send('initial', 'negotiate')
  await expect.poll(async () => (await fixture.workerFor(first.turn.id)).executionStatus, poll).toBe('completed')
  const state = async () => (await fixture.api('primary/config')).json()
  expect(await state()).toMatchObject({
    providerVersion: '1.0.0',
    modelConfig: { configId: 'model', currentValue: 'gemini-4-hydrogen' },
    thoughtLevelConfig: { configId: 'thinking-mode', currentValue: 'medium' },
  })
  expect((await fixture.api('primary/config', 'PATCH', { model: 'unknown' })).status).toBe(409)
  expect((await fixture.api('primary/config', 'PATCH', { model: 'gemini-3.8-flash', thoughtLevel: 'high' })).status).toBe(200)
  const second = await fixture.send('new', 'after configuration')
  await expect.poll(async () => (await fixture.workerFor(second.turn.id)).executionStatus, poll).toBe('completed')
  expect(await state()).toMatchObject({
    modelConfig: { currentValue: 'gemini-3.8-flash' }, thoughtLevelConfig: { currentValue: 'high' },
  })
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare("SELECT count(*) AS count FROM turns WHERE source = 'worker' AND json_extract(usage, '$.used') = 12").get()?.count).toBe(2)
}, 15000)

it('does not execute prompts when advertised accept-edits mode is never confirmed', async () => {
  await fixture.start({ steps: [chunk('unsafe prompt')], modeConfirmation: false })
  const sent = await fixture.send('mode', 'request')
  await expect.poll(async () => (await fixture.workerFor(sent.turn.id)).executionStatus, poll).toBe('failed')
  expect(await fixture.prompts()).toEqual([])
  expect((await fixture.bootstrap()).tailMessages).toContainEqual(expect.objectContaining({ role: 'system', kind: 'system_notice' }))
}, 15000)

it('measures consistent committed bootstrap cursors while a burst concurrently writes user messages and receipts', async () => {
  await fixture.start({ steps: [gate('hold-admission')] })
  const posts = Promise.all(Array.from({ length: 16 }, (_, index) => fixture.send('interleave-' + index, 'job')))
  const snapshots = await Promise.all(Array.from({ length: 12 }, () => fixture.bootstrap('?limit=5&taskLimit=2')))
  await posts
  const final = await fixture.bootstrap('?limit=5&taskLimit=2')
  expect(final).toMatchObject({ syncedSeq: 32, oldestLoadedSeq: 28, activeTasksTotal: 16 })
  for (const value of [...snapshots, final]) {
    expect(value.syncedSeq).toBe(value.activeTasksTotal * 2)
    expect(value.tailMessages.at(-1)?.seq ?? 0).toBe(value.syncedSeq)
    expect(value.tailMessages[0]?.seq ?? 0).toBe(value.oldestLoadedSeq)
    expect(value.tailMessages.length).toBeLessThanOrEqual(5)
    expect(value.activeTasks.length).toBeLessThanOrEqual(2)
  }
}, 15000)

it('fails the turn when the provider does not apply a requested configuration value', async () => {
  await fixture.start({ steps: [chunk('provider result')], acceptConfigOption: false })
  const first = await fixture.send('before', 'negotiate options')
  await expect.poll(async () => (await fixture.workerFor(first.turn.id)).executionStatus, poll).toBe('completed')
  expect((await fixture.api('primary/config', 'PATCH', { thoughtLevel: 'high' })).status).toBe(200)
  const second = await fixture.send('after', 'apply new config')
  await expect.poll(async () => (await fixture.workerFor(second.turn.id)).executionStatus, poll).toBe('failed')
  expect(await fixture.prompts()).toHaveLength(1)
  expect(await (await fixture.api('primary/config')).json()).toMatchObject({
    thoughtLevelConfig: { currentValue: 'medium' },
  })
}, 15000)
