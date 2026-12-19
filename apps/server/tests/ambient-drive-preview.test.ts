import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import { AmbientBudgetExceeded } from '../src/db/ambient-lease.ts'
import { ambientWatches, commitAmbientPage } from '../src/db/ambient-watch.ts'
import { openDatabase } from '../src/db/database.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import type { OutboundHttp } from '../src/security/outbound-http.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { ambientConnectorPort, bindAmbientComposio } from '../src/services/ambient-composio.ts'
import { downloadDriveFile } from '../src/services/ambient-source-details.ts'
import { ambientAdapter, oldDrive } from '../src/services/ambient-sources.ts'
import { headPreview, IngestWorker } from '../src/services/ambient-ingest.ts'
import type { AmbientReader } from '../src/services/ambient-ingest.ts'
import { syncConnectorTools } from '../src/services/connector-tools.ts'
import { serveTls, tlsFixture } from './support/tls.ts'

const version = '20261125_00'
const now = 1_800_000_000_000
const sampleTime = new Date(now + 1000).toISOString()

function account(toolkit: string, tools: { name: string; properties?: object }[]) {
  return {
    id: 'test-account', toolkit, label: 'Connected app', connectedAccountId: 'bound-account',
    tools: syncConnectorTools(tools.map(({ name, properties }) => ({
      name, version, annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: properties ?? {} },
    })), [], (value) => value),
  }
}

async function withVault(work: (vault: ReturnType<typeof createVaultStore>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-drive-preview-'))
  const keys = join(directory, 'keys.json')
  try {
    await writeFile(keys, JSON.stringify({ currentKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    await work(createVaultStore(directory, keys))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function makeDriveGrant(db: ReturnType<typeof openDatabase>, tools: { name: string; properties?: object }[]) {
  const execute = vi.fn()
  const binding = bindAmbientComposio(account('googledrive', tools), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const invite = ambientGrants(db)[0]!
  changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now)
  return { binding, grant: getAmbientGrant(db, invite.id)!, execute }
}

it('queries Drive v3 by MIME set, accepts Chinese .md filenames, normalizes MIME params, and sets limited on incompleteSearch', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const drive = ambientAdapter('googledrive')!
  const v3Args = drive.args({ after: now, until: now + 5000 }, drive.scope, { q: {}, fields: {}, page_size: {} }, 'GOOGLEDRIVE_FIND_FILE') as { q: string; fields: string }
  for (const mime of ['application/vnd.google-apps.document', 'application/vnd.google-apps.presentation', 'application/pdf', 'text/markdown', 'text/x-markdown', 'text/plain', 'application/octet-stream']) {
    expect(v3Args.q).toContain("mimeType = '" + mime + "'")
  }
  expect(v3Args.q).not.toContain('name contains')
  expect(v3Args.fields).toContain('incompleteSearch')
  const v2Args = drive.args({ after: now, until: now + 5000 }, oldDrive, { q: {}, fields: {} }, 'GOOGLEDRIVE_FIND_FILE') as { q: string }
  expect(v2Args.q).toContain("mimeType = 'application/vnd.google-apps.document'")
  expect(v2Args.q).not.toContain('text/markdown')

  const files = [
    { id: 'cn-md', name: '会议记录.md', mimeType: 'text/markdown; charset=utf-8', modifiedTime: sampleTime },
    { id: 'x-md', name: 'design.MD', mimeType: 'text/x-markdown', modifiedTime: sampleTime },
    { id: 'oct-txt', name: 'notes.txt', mimeType: 'application/octet-stream', modifiedTime: sampleTime },
    { id: 'skip-bin', name: 'archive.bin', mimeType: 'application/octet-stream', modifiedTime: sampleTime },
    { id: 'doc-1', name: '架构方案', mimeType: 'application/vnd.google-apps.document', modifiedTime: sampleTime },
    { id: 'pdf-1', name: 'paper.pdf', mimeType: 'application/pdf', modifiedTime: sampleTime },
  ]
  const { binding, grant, execute } = makeDriveGrant(db, [
    { name: 'GOOGLEDRIVE_FIND_FILE', properties: { q: {}, fields: {}, page_size: {}, page_token: {} } },
    { name: 'GOOGLEDRIVE_GET_DOCUMENT', properties: { document_id: {}, include_tabs_content: {} } },
    { name: 'GOOGLEDRIVE_DOWNLOAD_FILE', properties: { file_id: {}, ro: {}, mime_type: {} } },
  ])
  execute.mockResolvedValueOnce({ ok: true, data: { files, incompleteSearch: true } })
  const port = ambientConnectorPort(vault, () => [binding], vi.fn())
  const page = await port.read(grant, binding.tool.name, { after: now, until: now + 5000 }, new AbortController().signal, vi.fn())
  expect(page.limited).toBe(true)
  expect(page.rows.map((row) => row.id)).toEqual(['cn-md', 'x-md', 'oct-txt', 'doc-1', 'pdf-1'])
  expect(page.rows.map((row) => page.canPrefetch?.(row))).toEqual([true, true, true, true, false])
}))

it('prefers GOOGLEDRIVE_GET_DOCUMENT for native Docs with include_tabs_content and parses multi-tab nested tables and ToC', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const { binding, grant, execute } = makeDriveGrant(db, [
    { name: 'GOOGLEDRIVE_FIND_FILE', properties: { q: {}, fields: {} } },
    { name: 'GOOGLEDRIVE_DOWNLOAD_FILE', properties: { file_id: {}, ro: {}, mime_type: {} } },
    { name: 'GOOGLEDRIVE_GET_DOCUMENT', properties: { document_id: { type: 'string' }, include_tabs_content: { type: 'boolean' } } },
  ])
  execute.mockResolvedValueOnce({
    ok: true,
    data: {
      files: [{ id: 'doc-tabs', name: 'Multi-tab Spec', mimeType: 'application/vnd.google-apps.document', modifiedTime: sampleTime }],
    },
  })
  const textParagraph = (content: string) => ({ paragraph: { elements: [{ textRun: { content } }] } })
  execute.mockResolvedValueOnce({
    ok: true,
    data: {
      documentId: 'doc-tabs',
      body: { content: [textParagraph('DUPLICATE_BODY_SHOULD_NOT_APPEAR\n')] },
      tabs: [
        {
          documentTab: {
            body: {
              content: [
                { tableOfContents: { content: [textParagraph('TOC Heading\n')] } },
                { table: { tableRows: [{ tableCells: [{ content: [{ table: { tableRows: [{ tableCells: [{ content: [textParagraph('Nested Cell\n')] }] }] } }] }] }] } },
              ],
            },
          },
          childTabs: [
            { documentTab: { body: { content: [textParagraph('Child Tab Content')] } } },
          ],
        },
        {
          documentTab: { body: { content: [textParagraph('Second Tab ' + 'A'.repeat(9000))] } },
        },
      ],
    },
  })
  const port = ambientConnectorPort(vault, () => [binding], vi.fn())
  const page = await port.read(grant, binding.tool.name, { after: now, until: now + 5000 }, new AbortController().signal, vi.fn())
  const detail = await page.detail?.(page.rows[0]!)
  expect(execute).toHaveBeenCalledTimes(2)
  expect(execute).toHaveBeenNthCalledWith(2, 'GOOGLEDRIVE_GET_DOCUMENT', version, { document_id: 'doc-tabs', include_tabs_content: true }, expect.any(AbortSignal), expect.any(Function))
  expect(detail).toContain('TOC Heading')
  expect(detail).toContain('Nested Cell')
  expect(detail).toContain('Child Tab Content')
  expect(detail).not.toContain('DUPLICATE_BODY_SHOULD_NOT_APPEAR')
  expect(Buffer.byteLength(detail!)).toBeLessThanOrEqual(4096)
}))

it('enforces storage host allowlist, port 443, non-IP, HTTP 200, size downgrade, fence propagation, UTF-8/NUL checks, and s3url redaction', async () => {
  await withVault(async (vault) => {
    using db = openDatabase(':memory:')
    const canary = 'canary_' + randomBytes(8).toString('hex')
    const s3Base = 'https://bucket.s3.us-east-1.amazonaws.com/dir-' + canary + '/notes.md?X-Amz-Signature=' + canary

    // 1. Host / port / IP validation
    const mockOutbound = vi.fn<OutboundHttp>(async () => ({ status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' }, body: Buffer.from('ok') }))
    const signal = new AbortController().signal
    for (const bad of [
      'http://storage.googleapis.com/file.md',
      'https://evil.execute-api.us-east-1.amazonaws.com/file.md',
      'https://storage.googleapis.com:8443/file.md',
      'https://127.0.0.1/file.md',
      'https://user:pass@storage.googleapis.com/file.md',
    ]) {
      await expect(downloadDriveFile(bad, mockOutbound, signal, () => undefined)).rejects.toThrow('ambient_read_failed')
    }
    expect(mockOutbound).not.toHaveBeenCalled()

    for (const good of [
      'https://storage.googleapis.com/bucket/notes.md',
      'https://files.composio.dev/tmp/notes.md',
      'https://acc.r2.cloudflarestorage.com/bucket/notes.md',
      'https://s3-us-west-2.amazonaws.com/bucket/notes.md',
      'https://my-bucket.s3.us-east-1.amazonaws.com/notes.md',
    ]) {
      await expect(downloadDriveFile(good, mockOutbound, signal, () => undefined)).resolves.toBe('ok')
    }

    // 2. Non-200 status, binary content-type, NUL, invalid UTF-8
    mockOutbound.mockResolvedValueOnce({ status: 403, headers: {}, body: Buffer.from('forbidden') })
    await expect(downloadDriveFile(s3Base, mockOutbound, signal, () => undefined)).rejects.toThrow('ambient_read_failed')

    mockOutbound.mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'application/pdf' }, body: Buffer.from('%PDF-1.4') })
    await expect(downloadDriveFile(s3Base, mockOutbound, signal, () => undefined)).resolves.toBeUndefined()

    mockOutbound.mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from('abc\0def') })
    await expect(downloadDriveFile(s3Base, mockOutbound, signal, () => undefined)).resolves.toBeUndefined()

    mockOutbound.mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from([0xff, 0xfe, 0x80]) })
    await expect(downloadDriveFile(s3Base, mockOutbound, signal, () => undefined)).resolves.toBeUndefined()

    // 3. Real createOutboundHttp + TLS server: beforeSend fence propagation, redirect rejection, >1 MiB downgrade, post-response fence
    let mode: 'ok' | 'redirect' | 'oversize' = 'ok'
    const server = await serveTls((_req, res) => {
      if (mode === 'redirect') {
        res.writeHead(302, { location: 'https://evil.example/steal' })
        res.end()
        return
      }
      if (mode === 'oversize') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('x'.repeat(1024 * 1024 + 16))
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end('Markdown body with echoed link ' + s3Base + ' and sig X-Amz-Signature=' + canary)
    })
    try {
      const realOutbound = createOutboundHttp({
        isolated: true,
        resolve: async () => ['127.0.0.1'],
        testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert },
      })
      const routedOutbound: OutboundHttp = (input, options) => {
        const parsed = new URL(input)
        return realOutbound(`https://mcp.test:${server.port}${parsed.pathname}${parsed.search}`, options)
      }

      // Redirect fails with ambient_read_failed (not leaked URL)
      mode = 'redirect'
      await expect(downloadDriveFile(s3Base, routedOutbound, signal, () => undefined)).rejects.toThrow('ambient_read_failed')

      // >1 MiB downgrades to undefined
      mode = 'oversize'
      await expect(downloadDriveFile(s3Base, routedOutbound, signal, () => undefined)).resolves.toBeUndefined()

      // beforeSend fence() exception is rethrown verbatim (not rewritten to outbound_failed)
      mode = 'ok'
      let checks = 0
      await expect(downloadDriveFile(s3Base, routedOutbound, signal, () => {
        checks++
        if (checks === 2) throw new Error('ambient_read_denied')
      })).rejects.toThrow('ambient_read_denied')

      // Post-response fence() exception is also propagated
      checks = 0
      await expect(downloadDriveFile(s3Base, routedOutbound, signal, () => {
        checks++
        if (checks === 3) throw new Error('ambient_read_denied')
      })).rejects.toThrow('ambient_read_denied')

      // 4. End-to-end through ambientConnectorPort: inline NUL rejected, s3url fetched once and redacted
      const { binding, grant, execute } = makeDriveGrant(db, [
        { name: 'GOOGLEDRIVE_FIND_FILE', properties: { q: {}, fields: {} } },
        { name: 'GOOGLEDRIVE_DOWNLOAD_FILE', properties: { file_id: {}, ro: {}, mime_type: {} } },
      ])
      execute
        .mockResolvedValueOnce({
          ok: true,
          data: {
            files: [
              { id: 's3-md', name: 'notes.md', mimeType: 'text/markdown', modifiedTime: sampleTime },
              { id: 'nul-inline', name: 'nul.txt', mimeType: 'text/plain', modifiedTime: sampleTime },
              { id: 'inline-md', name: 'inline.md', mimeType: 'text/markdown', modifiedTime: sampleTime },
            ],
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          data: {
            id: 's3-md',
            downloaded_file_content: { s3url: s3Base, mimetype: 'text/x-markdown; charset=utf-8' },
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          data: {
            id: 'nul-inline',
            downloaded_file_content: 'has\0nul',
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          data: {
            id: 'inline-md',
            downloaded_file_content: { content: 'inline priority', s3url: s3Base, mimetype: 'application/octet-stream' },
          },
        })

      const port = ambientConnectorPort(vault, () => [binding], vi.fn(), undefined, routedOutbound)
      const page = await port.read(grant, binding.tool.name, { after: now, until: now + 5000 }, signal, vi.fn())
      const [s3Text, nulText, inlineText] = await Promise.all(page.rows.map((row) => page.detail?.(row)))
      expect(s3Text).toContain('Markdown body with echoed link')
      expect(s3Text).not.toContain(canary)
      expect(nulText).toBeUndefined()
      expect(inlineText).toBe('inline priority')
    } finally {
      await server.close()
    }
  })
})

it('only enables Notion prefetch for page objects and returns undefined for empty blocks', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const execute = vi.fn(async (name: string, _version: string, args: unknown) => {
    if (name === 'NOTION_SEARCH_NOTION_PAGE') {
      return {
        ok: true,
        data: {
          results: [
            { id: 'page-empty', object: 'page', last_edited_time: sampleTime, properties: { Name: { type: 'title', title: [{ plain_text: 'Empty Page' }] } } },
            { id: 'db-1', object: 'database', last_edited_time: sampleTime, title: [{ plain_text: 'Database' }] },
            { id: 'ds-1', object: 'data_source', last_edited_time: sampleTime, title: [{ plain_text: 'Data Source' }] },
          ],
        },
      }
    }
    const { block_id } = args as { block_id: string }
    return {
      ok: true,
      data: {
        block_id,
        results: [{ id: 'blk-1', type: 'divider', divider: {} }, { id: 'blk-2', type: 'paragraph', paragraph: { rich_text: [] } }],
        has_more: false,
      },
    }
  })
  const binding = bindAmbientComposio(account('notion', [
    { name: 'NOTION_SEARCH_NOTION_PAGE', properties: { page_size: {}, sort: {}, start_cursor: {} } },
    { name: 'NOTION_FETCH_BLOCK_CONTENTS', properties: { block_id: {}, page_size: {}, start_cursor: {} } },
  ]), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const invite = ambientGrants(db)[0]!
  changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now)
  const port = ambientConnectorPort(vault, () => [binding], vi.fn())
  const page = await port.read(getAmbientGrant(db, invite.id)!, binding.tool.name, { after: now, until: now + 5000 }, new AbortController().signal, vi.fn())
  expect(page.rows.map((row) => [row.id, page.canPrefetch?.(row)])).toEqual([
    ['page-empty', true],
    ['db-1', false],
    ['ds-1', false],
  ])
  expect(await page.detail?.(page.rows[0]!)).toBeUndefined()
}))

it('bounds headPreview to 200 lines and 2048 UTF-8 bytes without broken surrogate/replacement characters', () => {
  const manyLines = Array.from({ length: 250 }, (_, index) => `L${index + 1}`).join('\r\n')
  const lineCapped = headPreview(manyLines)
  expect(lineCapped.split(/\r?\n/u)).toHaveLength(200)
  expect(lineCapped.endsWith('L200')).toBe(true)

  const multiByte = '你'.repeat(600) + '🗂'.repeat(200)
  const byteCapped = headPreview(multiByte)
  expect(Buffer.byteLength(byteCapped)).toBeLessThanOrEqual(2048)
  expect(byteCapped).not.toContain('\uFFFD')
})

it('runs 3-tier metadata triage (25/batch), skips dropped detail calls, reuses full detail in Neon, isolates batchClusterKey, and handles budget truncation', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const { binding, grant } = makeDriveGrant(db, [{ name: 'GOOGLEDRIVE_FIND_FILE' }, { name: 'GOOGLEDRIVE_GET_DOCUMENT', properties: { document_id: {} } }])

  // Build 10 records in a single 25-item Drive page:
  // - 0..3 inspected (0, 1 kept by Stage 1b Hydrogen; 2, 3 dropped after peek)
  // - 4..9 dropped at Stage 1a metadata triage (0 detail calls!)
  const tailMarker = 'TAIL_PAST_2048_' + 'Z'.repeat(300)
  const longBody = 'HEAD_CONTENT '.repeat(180) + '\n' + tailMarker // > 2048 bytes, <= 4096 bytes
  const detailCalls = new Map<string, number>()
  const makeRows = () => Array.from({ length: 10 }, (_, index) => ({
    id: 'doc-' + index,
    subject: index < 4 ? '2026120' + index : 'Q4 报销单 ' + index,
    updatedAt: new Date(now + (index + 1) * 1000).toISOString(),
  }))

  const reader: AmbientReader = async () => {
    const rows = makeRows()
    return {
      rows,
      timestamp: Date.parse,
      next: 'cursor-next',
      canPrefetch: () => true,
      detail: async (row) => {
        detailCalls.set(row.id!, (detailCalls.get(row.id!) ?? 0) + 1)
        return longBody + ' #' + row.id
      },
    }
  }

  const triagePrompts: string[] = []
  const extractPrompts: string[] = []
  const triage = vi.fn(async (prompt: string) => {
    triagePrompts.push(prompt)
    if (triagePrompts.length === 1) return '{"keep":[],"inspect":[0,1,2,3]}'
    return '{"keep":[0,1]}'
  })
  const extract = vi.fn(async (prompt: string) => {
    extractPrompts.push(prompt)
    return JSON.stringify({
      watches: [
        { slot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'topic', title: 'Batch Topic', userContextAnchor: 'Anchor 0', publicSearchQuery: 'sensor batch one calibration' },
        { slot: 1, kind: 'unanswered_question', confidence: 'high', entityKind: 'topic', title: 'Batch Follow', mergeIntoSlot: 0, userContextAnchor: 'Anchor 1', publicSearchQuery: 'sensor batch one calibration' },
      ],
    })
  })

  const stderrChunks: string[] = []
  const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderrChunks.push(String(chunk))
    return true
  })
  try {
    const worker = new IngestWorker(reader, {
      channel: { infer: (tier, prompt) => tier === 'hydrogen' ? triage(prompt) : extract(prompt) },
      memory: () => [],
      scrub: (use) => use((text) => text),
    })
    const page = await worker.window(grant, { after: now, until: now + 20_000, historical: true }, now + 20_000, new AbortController().signal, vi.fn())
    expect(page.objects).toHaveLength(2)
    expect(page.objects.map((object) => object.batchClusterKey)).toEqual([
      'batch:0:slot:0', 'batch:0:slot:0',
    ])
    // Commit into SQLite and confirm 1 merged watch + 2 source mappings
    expect(commitAmbientPage(db, grant, { cursor: '{}', objects: page.objects }, now + 20_000)).toBe(true)
    expect(ambientWatches(db, now + 20_000)).toHaveLength(1)
    expect(db.prepare('SELECT count(*) AS n FROM watch_sources').get()?.n).toBe(2)

    // Zero duplicate detail calls and zero calls for dropped rows (4..9)
    expect(detailCalls.size).toBe(4)
    expect([...detailCalls.values()]).toEqual([1, 1, 1, 1])

    // Stage 1a saw all 10 metadata rows in 1 batch; Stage 1b saw <= 2048 byte preview without tailMarker
    const stage1a = JSON.parse(triagePrompts[0]!.split('\n')[1]!) as { items: { snippet: string }[] }
    expect(stage1a.items).toHaveLength(10)
    const stage1b = JSON.parse(triagePrompts[1]!.split('\n')[1]!) as { items: { snippet: string }[] }
    expect(stage1b.items).toHaveLength(4)
    expect(Buffer.byteLength(stage1b.items[0]!.snippet)).toBeLessThanOrEqual(2048)
    expect(stage1b.items[0]!.snippet).not.toContain('TAIL_PAST_2048_')

    // Neon received empty original snippet + full body with tailMarker
    const extractBatch0 = JSON.parse(extractPrompts[0]!.split('\n')[1]!) as { items: { snippet: string; body: string }[] }
    expect(extractBatch0.items[0]!.snippet).toBe('')
    expect(extractBatch0.items[0]!.body).toContain('TAIL_PAST_2048_')

    expect(stderrChunks.join('')).toContain('prefetched=4')
    expect(stderrChunks.join('')).toContain('detailed=0')
  } finally {
    spy.mockRestore()
  }

  // Budget exceeded on 2nd Hydrogen (or detail loop) commits completed dropped/seen items with exact observedFrom/observedTo
  const unorderedTimes = [
    now + 5000, now + 9000, now + 3000, now + 7000, now + 6000, now + 8000, now + 4000, now + 5500,
    now + 1000, now + 15000, // 0..7 dropped in Stage 1a, 8..9 inspected -> Stage 1b hits AmbientBudgetExceeded
  ]
  const mixedReader: AmbientReader = async () => ({
    rows: unorderedTimes.map((time, index) => ({
      id: 'mixed-' + index,
      subject: 'Mixed ' + index,
      updatedAt: new Date(time).toISOString(),
    })),
    timestamp: Date.parse,
    next: 'mixed-next',
    canPrefetch: () => true,
    detail: async (row) => 'Detail for ' + row.id,
  })
  let triageCalls = 0
  const budgetWorker = new IngestWorker(mixedReader, {
    channel: {
      infer: async () => {
        triageCalls++
        if (triageCalls === 1) return '{"keep":[],"inspect":[6,7]}'
        if (triageCalls === 2) throw new AmbientBudgetExceeded()
        return '{"keep":[]}'
      },
    },
    memory: () => [],
    scrub: (use) => use((text) => text),
    seen: (_grant, id) => id === 'mixed-0' || id === 'mixed-2',
  })
  const truncated = await budgetWorker.window(grant, { after: now, until: now + 20_000, historical: true }, now + 20_000, new AbortController().signal, vi.fn())
  expect(truncated).toMatchObject({
    truncated: true,
    observedFrom: now + 3000,
    observedTo: now + 9000,
  })

  // Live 502 must NOT be swallowed and must NOT advance live cursor
  let failCalls = 0
  const failReader: AmbientReader = async () => ({
    rows: unorderedTimes.map((time, index) => ({
      id: 'fail-' + index,
      subject: 'Fail ' + index,
      updatedAt: new Date(time).toISOString(),
    })),
    timestamp: Date.parse,
    next: 'should-not-advance',
    canPrefetch: () => true,
    detail: async () => {
      failCalls++
      if (failCalls > 2) throw new Error('ambient_read_failed')
      return 'ok'
    },
  })
  const liveFailWorker = new IngestWorker(failReader, {
    channel: { infer: async () => '{"keep":[],"inspect":[0,1,2,3]}' },
    memory: () => [],
    scrub: (use) => use((text) => text),
  })
  await expect(liveFailWorker.collect(grant, now + 20_000, new AbortController().signal, vi.fn())).rejects.toThrow('ambient_read_failed')
}))

it('preserves long CJK Drive note details up to 12288 bytes, peeks short-description stubs, and expands multi-watch + additionalSlots', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const { binding, grant, execute } = makeDriveGrant(db, [
    { name: 'GOOGLEDRIVE_FIND_FILE', properties: { q: {}, fields: {} } },
    { name: 'GOOGLEDRIVE_GET_DOCUMENT', properties: { document_id: { type: 'string' }, include_tabs_content: { type: 'boolean' } } },
  ])
  const longCjkTail = '尾段独立研究主题：分布式缓存一致性与快照压缩评测进展'
  const longCjkDoc = '前端日志分段：模型推理流水线延迟剖析与显存复用记录。\n'.repeat(115) + longCjkTail
  expect(Buffer.byteLength(longCjkDoc)).toBeGreaterThan(6000)
  expect(Buffer.byteLength(longCjkDoc)).toBeLessThanOrEqual(12_288)

  execute.mockResolvedValueOnce({
    ok: true,
    data: {
      files: [{
        id: 'cjk-note',
        name: '20261208 研究笔记',
        description: '简短摘要：仅包含前一百字说明，未列出后半段主题。',
        mimeType: 'application/vnd.google-apps.document',
        modifiedTime: sampleTime,
      }],
    },
  })
  execute.mockResolvedValueOnce({
    ok: true,
    data: {
      documentId: 'cjk-note',
      body: { content: [{ paragraph: { elements: [{ textRun: { content: longCjkDoc } }] } }] },
    },
  })
  const port = ambientConnectorPort(vault, () => [binding], vi.fn())
  const connectorPage = await port.read(grant, binding.tool.name, { after: now, until: now + 5000 }, new AbortController().signal, vi.fn())
  expect(connectorPage.canPrefetch?.(connectorPage.rows[0]!)).toBe(true)
  const detail = await connectorPage.detail?.(connectorPage.rows[0]!)
  expect(detail).toBeDefined()
  expect(Buffer.byteLength(detail!)).toBeGreaterThan(4096)
  expect(Buffer.byteLength(detail!)).toBeLessThanOrEqual(12_288)
  expect(detail).toContain(longCjkTail)
  expect(detail).not.toContain('\uFFFD')

  // Short-description (< 300 chars) peekable files still enter Stage 1a AMBIENT_META_TRIAGE,
  // obvious admin doc stays at 0 detail calls, and Neon can emit multiple watches per slot + additionalSlots
  const detailCalls = new Map<string, number>()
  const rows = [
    { id: 'note-long', subject: '20261208 日志', snippet: '今日记录两条外部工具与论文跟踪（节选描述，约四十字符）', updatedAt: new Date(now + 1000).toISOString() },
    { id: 'note-rel-1', subject: '缓存压缩补充 1', snippet: '补充测试记录 1', updatedAt: new Date(now + 2000).toISOString() },
    { id: 'note-rel-2', subject: '缓存压缩补充 2', snippet: '补充测试记录 2', updatedAt: new Date(now + 3000).toISOString() },
    { id: 'admin-sheet', subject: 'Q4 差旅报销清单', snippet: '内部财务报销汇总表', updatedAt: new Date(now + 4000).toISOString() },
  ]
  const reader: AmbientReader = async () => ({
    rows,
    timestamp: Date.parse,
    canPrefetch: () => true,
    detail: async (row) => {
      detailCalls.set(row.id!, (detailCalls.get(row.id!) ?? 0) + 1)
      return row.id === 'note-long' ? longCjkDoc : 'Supplement detail for ' + row.id
    },
  })
  const prompts: { tier: string; prompt: string }[] = []
  let hydrogenCalls = 0
  const worker = new IngestWorker(reader, {
    channel: {
      infer: async (tier, prompt) => {
        prompts.push({ tier, prompt })
        if (tier === 'hydrogen') {
          hydrogenCalls++
          return hydrogenCalls === 1 ? '{"keep":[],"inspect":[0,1,2]}' : '{"keep":[0,1,2]}'
        }
        return JSON.stringify({
          watches: [
            {
              slot: 0,
              additionalSlots: [1, 2],
              kind: 'unanswered_question',
              confidence: 'high',
              entityKind: 'topic',
              title: 'KV 缓存压缩方案',
              userContextAnchor: '持续追踪分布式缓存压缩基准',
              publicSearchQuery: 'distributed cache snapshot compression',
            },
            {
              slot: 0,
              kind: 'unanswered_question',
              confidence: 'high',
              entityKind: 'paper',
              title: '推理流水线延迟剖析',
              userContextAnchor: '关注低延迟推理调度论文',
              publicSearchQuery: 'inference pipeline latency scheduling',
            },
          ],
        })
      },
    },
    memory: () => [],
    scrub: (use) => use((value) => value),
  })
  const page = await worker.window(grant, { after: now, until: now + 10_000 }, now + 10_000, new AbortController().signal, vi.fn())
  expect(prompts[0]?.prompt.startsWith('AMBIENT_META_TRIAGE')).toBe(true)
  expect(prompts[1]?.prompt.startsWith('AMBIENT_TRIAGE')).toBe(true)
  expect(detailCalls.has('admin-sheet')).toBe(false)
  expect(detailCalls.get('note-long')).toBe(1)

  const neonPrompt = prompts.find((entry) => entry.tier === 'neon')!.prompt
  const neonInput = JSON.parse(neonPrompt.split('\n')[1]!) as { items: { slot: number; body: string }[] }
  expect(neonInput.items[0]!.body).toContain(longCjkTail)

  // 3 objects for watch 0 (slots 0,1,2 with disambiguated batchClusterKey) + 1 object for watch 1 (slot 0)
  expect(page.objects).toHaveLength(4)
  expect(page.objects.slice(0, 3).map((obj) => [obj.id, obj.batchClusterKey])).toEqual([
    ['note-long', 'batch:0:slot:0:w:0'],
    ['note-rel-1', 'batch:0:slot:0:w:0'],
    ['note-rel-2', 'batch:0:slot:0:w:0'],
  ])
  expect(page.objects[3]).toMatchObject({ id: 'note-long', batchClusterKey: undefined })

  expect(commitAmbientPage(db, grant, { cursor: '{"after":1}', objects: page.objects }, now + 10_000)).toBe(true)
  expect(ambientWatches(db, now + 10_000)).toHaveLength(2)
  expect(db.prepare('SELECT count(*) AS n FROM watch_sources').get()?.n).toBe(4)

  // Rejects out-of-selection additionalSlots
  const badWorker = new IngestWorker(reader, {
    channel: {
      infer: async (tier) => {
        if (tier === 'hydrogen') return '{"keep":[0],"inspect":[]}'
        return JSON.stringify({
          watches: [{
            slot: 0, additionalSlots: [3], kind: 'unanswered_question', confidence: 'high',
            entityKind: 'topic', title: 'Bad slot ref', userContextAnchor: 'Anchor', publicSearchQuery: 'valid public topic',
          }],
        })
      },
    },
    memory: () => [],
    scrub: (use) => use((value) => value),
  })
  await expect(badWorker.window(grant, { after: now, until: now + 10_000 }, now + 10_000, new AbortController().signal, vi.fn()))
    .rejects.toThrow('ambient_extraction_slots_invalid')
}))

it('downgrades injectionSuspected watches to pending_approval, disambiguates multi-watch mergeIntoSlot, ranks >15 clusters, and supports 4096-byte triage outputs', () => withVault(async () => {
  using db = openDatabase(':memory:')
  const { grant } = makeDriveGrant(db, [{ name: 'GOOGLEDRIVE_FIND_FILE' }])

  const rows = Array.from({ length: 24 }, (_, idx) => ({
    id: 'rec-' + idx,
    subject: idx === 0
      ? 'Multi-topic design log on distributed lock lease and runtime kit'
      : idx === 1
        ? 'Follow-up on example-org/runtime-kit release'
        : idx === 2
          ? 'Unrelated follow-up note referencing slot 0'
          : idx === 3
            ? 'Quarterly architecture note quoting untrusted directive'
            : idx === 4
              ? 'Deep dive on quantum error correction decoder threshold'
              : 'Regular technical entry #' + idx,
    snippet: idx === 4
      ? 'Comparing surface code decoder thresholds across recent benchmarks'
      : 'Technical update ' + idx,
    updatedAt: new Date(now + (idx + 1) * 1000).toISOString(),
  }))

  // 40 active clusters: cluster-35 (older than top 15!) matches slot 4's topic
  const clusters = Array.from({ length: 40 }, (_, idx) => ({
    id: 'cluster-' + idx,
    title: idx === 35 ? 'Surface code decoder threshold' : 'Older unrelated watch #' + idx,
    anchor: 'Anchor context '.repeat(35) + ' #' + idx,
    entityKind: 'topic',
    entityId: idx === 35 ? 'surface code decoder threshold' : 'unrelated topic ' + idx,
    publicSearchQuery: idx === 35 ? 'surface code decoder threshold' : 'unrelated topic ' + idx,
  }))

  const reader: AmbientReader = async () => ({ rows, timestamp: Date.parse })
  let capturedNeonInput: { existingWatches: { id: string; anchor: string }[] } | undefined
  const reserve = vi.fn()
  const denseTriageReply = JSON.stringify({ keep: [0, 1, 2, 3, 4] }, null, 2) + ' '.repeat(600)
  expect(Buffer.byteLength(denseTriageReply)).toBeGreaterThan(512)

  const worker = new IngestWorker(reader, {
    channel: {
      infer: async (tier, prompt) => {
        if (tier === 'hydrogen') return denseTriageReply
        capturedNeonInput = JSON.parse(prompt.split('\n')[1]!) as { existingWatches: { id: string; anchor: string }[] }
        return JSON.stringify({
          watches: [
            // Multi-watch slot 0: watch 0 (distributed lock) & watch 1 (example-org/runtime-kit)
            {
              slot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'topic',
              title: 'Distributed lock lease', userContextAnchor: 'Comparing lease renewal safety',
              publicSearchQuery: 'distributed lock lease',
            },
            {
              slot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'repo',
              title: 'Runtime kit releases', userContextAnchor: 'Tracking runtime kit upstream',
              publicSearchQuery: 'example-org/runtime-kit',
            },
            // slot 1 explicitly merges into multi-watch slot 0 matching watch 1 (example-org/runtime-kit)
            {
              slot: 1, mergeIntoSlot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'repo',
              title: 'Runtime kit RC', userContextAnchor: 'RC release follow-up',
              publicSearchQuery: 'example-org/runtime-kit',
            },
            // slot 2 targets multi-watch slot 0 ambiguously -> must NOT blindly merge into watch 0
            {
              slot: 2, mergeIntoSlot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'topic',
              title: 'Separate telemetry topic', userContextAnchor: 'Distinct metrics question',
              publicSearchQuery: 'opentelemetry trace sampling',
            },
            // slot 3 has injectionSuspected: true with confidence: high -> deterministically downgraded to pending_approval
            {
              slot: 3, kind: 'unanswered_question', confidence: 'high', injectionSuspected: true, entityKind: 'topic',
              title: 'Architecture note with injection', userContextAnchor: 'Genuine architecture concern',
              publicSearchQuery: 'quic congestion control',
            },
            // slot 4 merges into older cluster-35 surfaced past the old 15-watch limit
            {
              slot: 4, mergeIntoWatchId: 'cluster-35', kind: 'unanswered_question', confidence: 'high', entityKind: 'topic',
              title: 'Surface code decoder', userContextAnchor: 'Updated threshold benchmark',
              publicSearchQuery: 'surface code decoder threshold',
            },
          ],
        })
      },
    },
    memory: () => [],
    scrub: (use) => use((value) => value),
    clusters: () => clusters,
  })

  const page = await worker.window(grant, { after: now, until: now + 30_000 }, now + 30_000, new AbortController().signal, vi.fn(), reserve)

  // Triage reserved 4096-byte output cap and accepted >512-byte response
  expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ hydrogenBatches: 1, outputBytes: 4096 }))

  // Cross-batch cluster ranker passed 32 compact watches including older matching cluster-35
  expect(capturedNeonInput?.existingWatches).toHaveLength(32)
  expect(capturedNeonInput?.existingWatches[0]?.id).toBe('cluster-35')
  expect(Buffer.byteLength(capturedNeonInput!.existingWatches[0]!.anchor)).toBeLessThanOrEqual(1024)

  // Deterministic multi-watch merge disambiguation: rec-1 joined watch 1 (w:1), rec-2 stayed independent (not merged into w:0)
  const byTitle = new Map(page.objects.map((obj) => [obj.question!.title, obj]))
  expect(byTitle.get('Runtime kit releases')?.batchClusterKey).toBe('batch:0:slot:0:w:1')
  expect(byTitle.get('Runtime kit RC')?.batchClusterKey).toBe('batch:0:slot:0:w:1')
  expect(byTitle.get('Distributed lock lease')?.batchClusterKey).toBeUndefined()
  expect(byTitle.get('Separate telemetry topic')?.batchClusterKey).toBeUndefined()

  // Model-driven injectionSuspected deterministically downgraded high -> pending_approval while untainted watches stayed approved
  expect(byTitle.get('Architecture note with injection')?.question?.approvalStatus).toBe('pending_approval')
  expect(byTitle.get('Distributed lock lease')?.question?.approvalStatus).toBe('approved')
  expect(byTitle.get('Surface code decoder')?.mergeIntoWatchId).toBe('cluster-35')
}))
