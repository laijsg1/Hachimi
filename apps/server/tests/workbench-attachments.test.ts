import { mkdtemp, rm, mkdir, symlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { scopedWorkerInput } from '../src/acp/scoped-executor.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { beginCancellation, recoverPrimaryTasks, settleCancellation } from '../src/db/steering.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { attachmentFormat } from '../src/services/attachment-format.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { sealPartialWorkerReports, sealWorkerReports } from '../src/services/report-sealing.ts'

it('holds disk quota across concurrent writes, reclaims expired orphans, and preserves newly stored files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-attachment-quota-'))
  try {
    using db = openDatabase(':memory:')
    const store = createAttachmentStore(db, directory, 6)
    const writes = await Promise.allSettled(['first', 'second'].map((name) => store.upload(name, Buffer.from('text'), 'text/plain')))
    expect(writes.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    const written = writes[0]
    if (written?.status !== 'fulfilled') throw new Error('attachment missing')
    const { id, createdAtMs } = written.value
    expect((await store.read(id))?.bytes.toString('utf8')).toBe('text')
    await store.sweep(createdAtMs + 23 * 60 * 60 * 1000)
    expect(await store.read(id)).toBeDefined()
    await store.sweep(createdAtMs + 24 * 60 * 60 * 1000)
    expect(await store.read(id)).toBeUndefined()
    const replacement = await store.upload('replacement', Buffer.from('text'), 'text/plain')
    expect(replacement.id).not.toBe(id)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('provisions only one fresh report directory for a new isolated ACP session and rejects foreign paths and MCP servers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-scoped-worker-'))
  try {
    const reports = join(directory, 'reports')
    await mkdir(reports)
    const turn = join(reports, 'af4e3f8b-8d79-4708-a399-40c696c91989')
    const input = (cwd: string, mcpServers: unknown[] = []) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd, mcpServers } }) + '\n'
    const stream = scopedWorkerInput(directory)
    stream.end(input(turn))
    const [bytes] = await once(stream, 'data')
    expect(String(bytes)).toBe(input(turn))
    const outside = scopedWorkerInput(directory)
    outside.end(input(directory))
    await expect(once(outside, 'error')).resolves.toMatchObject([expect.any(Error)])
    const credentials = scopedWorkerInput(directory)
    credentials.end(input(turn, [{ name: 'foreign' }]))
    await expect(once(credentials, 'error')).resolves.toMatchObject([expect.any(Error)])
    const link = join(reports, '6cff5185-db39-40a7-92c1-196d8c81eb01')
    await symlink(directory, link)
    const symlinked = scopedWorkerInput(directory)
    symlinked.end(input(link))
    await expect(once(symlinked, 'error')).resolves.toMatchObject([expect.any(Error)])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.each([
  ['jpeg', Buffer.from('ffd8ffc0000b080002000301011100ffd9', 'hex'), 3, 2],
  ['gif', Buffer.from('47494638396105000700000000', 'hex'), 5, 7],
  ['webp', Buffer.from('524946461600000057454250565038580a00000000000000040000060000', 'hex'), 5, 7],
] as const)('checks %s magic bytes and header dimensions', (name, bytes, width, height) => {
  expect(attachmentFormat(bytes, 'application/octet-stream')).toEqual({ mediaType: 'image/' + name, width, height })
  expect(() => attachmentFormat(bytes.subarray(0, 10), 'image/' + name)).toThrow('不支持的附件格式')
})

it('P1-6: sweep removes expired unbound uploads while preserving sealed partial cancellation reports', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-attachment-partial-'))
  try {
    using db = openDatabase(':memory:')
    const store = createAttachmentStore(db, directory)
    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    admitPrimaryMessage(db, sessionId, { localId: 'p1-6', text: 'Write partial report' }, {
      now, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes,
    })
    const task = claimTask(db, sessionId, 'worker', 'epoch', now + 1)!

    const orphanUpload = await store.upload('orphan.txt', Buffer.from('orphan'), 'text/plain')
    const reportDir = join(directory, 'reports', task.id)
    await mkdir(reportDir, { recursive: true })
    await writeFile(join(reportDir, 'draft.md'), '# Partial draft\nKept past 24h')
    const sealedNames = await sealPartialWorkerReports(db, directory, store, task, task.id)
    expect(sealedNames.map(({ name }) => name)).toEqual(['draft.md'])
    const partialRow = db.prepare("SELECT id, origin, turn_id, message_id, created_at_ms FROM attachments WHERE turn_id = ? AND origin = 'report'").get(task.id) as {
      id: string; origin: string; turn_id: string; message_id: string | null; created_at_ms: number
    }
    expect(partialRow).toMatchObject({ origin: 'report', turn_id: task.id, message_id: null })

    const sweepAt = Math.max(orphanUpload.createdAtMs, partialRow.created_at_ms) + 24 * 60 * 60 * 1000
    await store.sweep(sweepAt)

    expect(await store.read(orphanUpload.id)).toBeUndefined()
    expect((await store.read(partialRow.id))?.bytes.toString('utf8')).toBe('# Partial draft\nKept past 24h')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.each([false, true])('binds limited partial reports to one cancellation notice (steered=%s)', async (steer) => {
  const directory = await mkdtemp(join(tmpdir(), 'partial-notice-'))
  try {
    using db = openDatabase(':memory:')
    const store = createAttachmentStore(db, directory)
    const session = initializePrimary(db, 1)
    admitPrimaryMessage(db, session, { localId: 'input', text: 'report' }, {
      now: 1, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes,
    })
    const turn = claimTask(db, session, 'worker', 'epoch', 2)!
    const reportDir = join(directory, 'reports', turn.id)
    await mkdir(reportDir, { recursive: true })
    const large = Buffer.alloc(8 * 1024 * 1024)
    for (let i = 0; i < 20; ++i) await writeFile(join(reportDir, i + '.md'), steer ? large : 'draft')
    for (const name of ['0-private.json', '0-private.txt']) await writeFile(join(reportDir, name), 'shared cwd')
    const links = Array.from({ length: 20 }, (_, i) => `[draft](reports/${i}.md)`).join(' ')
    const completed = await sealWorkerReports(directory, store, turn, links)
    expect(completed.attachments).toHaveLength(steer ? 4 : 8)
    expect(completed.omitted).toBe(steer ? 16 : 12)
    const [files, concurrent] = await Promise.all([sealPartialWorkerReports(db, directory, store, turn, turn.id, true),
      sealPartialWorkerReports(db, directory, store, turn, turn.id, true)])
    expect(concurrent).toEqual(files)
    expect(files).toHaveLength(steer ? 4 : 8)
    expect(files.every(({ name }) => name.endsWith('.md'))).toBe(true)
    expect(await sealPartialWorkerReports(db, directory, store, turn, turn.id, true)).toEqual(files)
    const total = db.prepare('SELECT sum(byte_size) AS total FROM attachments WHERE report_scope=?').get(turn.id)?.total
    expect(total).toBe(steer ? 32 * 1024 * 1024 : 8 * 5)
    beginCancellation(db, session, turn.id, turn.generation, 3, steer ? 'new direction' : undefined)
    const result = settleCancellation(db, turn, 4, 'epoch', true)
    expect(result?.message).toMatchObject({ role: 'system', kind: 'system_notice', attachments: files,
      text: expect.stringContaining(steer ? '已改向' : '已停止') })
    expect(db.prepare('SELECT count(*) AS n FROM attachments WHERE turn_id=? AND message_id=?').get(turn.id, result!.message!.id)?.n).toBe(files.length)
    expect(db.prepare("SELECT 1 FROM delivery_outbox WHERE kind='done'").get()).toBeUndefined()
    expect(settleCancellation(db, turn, 5, 'epoch', true)).toBeUndefined()
    if (steer) {
      const other = await store.seal('draft.md', Buffer.from('earlier attempt'), 'text/markdown', { turnId: turn.id, sessionId: session, reportScope: 'earlier' })
      const expiry = Date.now() + 86_400_001
      await store.sweep(expiry)
      expect(await store.read(other.id)).toBeDefined()
      const next = claimTask(db, session, 'worker', 'epoch', 6)!
      completeTask(db, next, 'completed', 7, null)
      await store.sweep(expiry)
      expect(await store.read(other.id)).toBeUndefined()
      expect(db.prepare('SELECT 1 FROM attachments WHERE id=?').get(other.id)).toBeUndefined()
      expect(await store.read(files[0]!.id)).toBeDefined()
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('binds reports from distinct attempts with identical names when recovering cancellation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'recover-reports-'))
  const path = join(directory, 'cache.sqlite')
  try {
    const ids: string[] = []
    {
      using db = openDatabase(path)
      const session = initializePrimary(db, 1)
      admitPrimaryMessage(db, session, { localId: 'input', text: 'report' }, {
        now: 1, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes,
      })
      const turn = claimTask(db, session, 'worker', 'epoch', 2)!
      const store = createAttachmentStore(db, directory)
      for (const scope of [turn.id, 'retry']) {
        const root = join(directory, 'reports', scope)
        await mkdir(root, { recursive: true })
        await writeFile(join(root, 'draft.md'), scope)
        const [file] = await sealPartialWorkerReports(db, directory, store, turn, scope)
        ids.push(file!.id)
      }
      beginCancellation(db, session, turn.id, turn.generation, 3)
    }
    using db = openDatabase(path)
    recoverPrimaryTasks(db, 4, 'restart')
    const notices = db.prepare("SELECT id,attachments FROM messages WHERE kind='system_notice'").all()
    expect(notices).toHaveLength(1)
    expect(JSON.parse(String(notices[0]!.attachments)).map((file: { id: string }) => file.id)).toEqual(ids)
    expect(new Set(ids).size).toBe(2)
    expect(db.prepare('SELECT message_id FROM attachments').all()).toEqual(ids.map(() => ({ message_id: notices[0]!.id })))
  } finally { await rm(directory, { recursive: true, force: true }) }
})
