import { mkdtemp, rm, mkdir, symlink } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { scopedWorkerInput } from '../src/acp/scoped-executor.ts'
import { openDatabase } from '../src/db/database.ts'
import { attachmentFormat } from '../src/services/attachment-format.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'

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
