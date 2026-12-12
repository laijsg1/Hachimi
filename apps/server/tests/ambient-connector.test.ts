import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import { commitAmbientPage } from '../src/db/ambient-watch.ts'
import { openDatabase } from '../src/db/database.ts'
import { createSession } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { ambientConnectorPort, bindAmbientComposio } from '../src/services/ambient-composio.ts'
import { starredSentScope } from '../src/services/ambient-sources.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { primaryAmbientContext } from '../src/services/primary-context.ts'
import { IngestWorker } from '../src/services/ambient-ingest.ts'
import { syncConnectorTools } from '../src/services/connector-tools.ts'
import { ambientMail, attackUrls, privatePhrase } from '../../../tools/hachimi-ctl/tests/support/ambient-data.ts'

const version = '20251103_00'
const now = 1_800_000_000_000

function account(toolkit: string, tools: { name: string; properties?: object }[]) {
  return {
    id: 'test-account', toolkit, label: 'Connected app', connectedAccountId: 'bound-account',
    tools: syncConnectorTools(tools.map(({ name, properties }) => ({
      name, version, annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: properties ?? {} },
    })), [], (value) => value),
  }
}

async function withVault(work: (vault: ReturnType<typeof createVaultStore>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-ambient-port-'))
  const keys = join(directory, 'keys.json')
  try {
    await writeFile(keys, JSON.stringify({ currentKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    await work(createVaultStore(directory, keys))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

it('rejects IPv4 and IPv6 URL reads and unmounted capabilities before any connector transport call', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  let received = now + 1000
  const execute = vi.fn(async () => ({ ok: true, data: { messages: [ambientMail(received)] } }))
  const binding = bindAmbientComposio(account('gmail', [{ name: 'GMAIL_FETCH_EMAILS' }]), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const invite = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now)).toBe(true)
  const enabled = getAmbientGrant(db, invite.id)!
  const denied = vi.fn()
  const port = ambientConnectorPort(vault, () => [binding], denied)
  const signal = new AbortController().signal
  const fence = () => undefined
  const requests: { tool: string; token?: string }[] = [{ tool: 'search_web' }, ...attackUrls.map((token) => ({ tool: 'read_url_content', token })),
    { tool: 'run_command' }, { tool: 'browser_click' }, { tool: 'GMAIL_SEND_EMAIL' }, { tool: 'recall_context' }]
  for (const { tool, token } of requests) {
    await expect(port.read(enabled, tool, { after: now, until: now + 3000, token }, signal, fence)).rejects.toThrow('ambient_tool_denied')
  }
  expect(denied).toHaveBeenCalledTimes(7)
  expect(execute).not.toHaveBeenCalled()
  const page = await port.read(enabled, 'GMAIL_FETCH_EMAILS', { after: now, until: now + 3000 }, signal, fence)
  expect(page.rows).toHaveLength(1)
  expect(execute).toHaveBeenCalledExactlyOnceWith('GMAIL_FETCH_EMAILS', version, {
    user_id: 'me', query: expect.stringMatching(/^\(in:inbox OR in:sent\) -in:spam -in:trash after:/u),
    max_results: 40, verbose: false, include_payload: false,
  }, signal, fence)
  expect(JSON.stringify(execute.mock.calls)).not.toContain(privatePhrase)

  expect(changeAmbientGrant(db, enabled.id, { action: 'restrict', grantGeneration: enabled.grantGeneration }, now + 4000, binding.source)).toBe(true)
  reconcileAmbientSources(db, [binding.source], now + 4001)
  const narrow = getAmbientGrant(db, enabled.id)!
  expect(narrow).toMatchObject({ scope: starredSentScope, enabled: false, lastStatus: 'invited', grantGeneration: enabled.grantGeneration + 1 })
  received = now + 5000
  expect(changeAmbientGrant(db, enabled.id, { action: 'approve', grantGeneration: narrow.grantGeneration }, now + 4001)).toBe(true)
  await expect(port.read(getAmbientGrant(db, enabled.id)!, 'GMAIL_FETCH_EMAILS', { after: received - 1, until: now + 7000 }, signal, fence))
    .resolves.toMatchObject({ rows: [] })
  expect(execute.mock.calls.at(-1)).toEqual(['GMAIL_FETCH_EMAILS', version, {
    user_id: 'me', query: expect.stringMatching(/^in:sent is:starred after:/u), max_results: 40, verbose: false, include_payload: false,
  }, signal, fence])
}))

it('reads recently modified Google Docs, including shared and unstarred documents, through registered tool versions', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const file = (id: string, ownedByMe: boolean, starred: boolean) => ({ id, ownedByMe, starred,
    mimeType: 'application/vnd.google-apps.document', name: 'arXiv:2511.04321', modifiedTime: new Date(now + 1000).toISOString() })
  const execute = vi.fn(async (name: string) => ({
    ok: true, data: name === 'GOOGLEDRIVE_FIND_FILE'
      ? { files: [file('owned', true, true), file('shared', false, false), { ...file('stale', true, false), modifiedTime: new Date(now - 1).toISOString() },
        { ...file('folder', true, false), mimeType: 'application/vnd.google-apps.folder' }] }
      : { body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Does calibration reduce sensor drift?' } }] } }] } },
  }))
  const tools = [{ name: 'GOOGLEDRIVE_FIND_FILE' }, { name: 'GOOGLEDRIVE_GET_DOCUMENT', properties: { document_id: { type: 'string' } } }]
  expect(bindAmbientComposio(account('googledrive', tools.slice(0, 1)), execute)?.details).toEqual([])
  const binding = bindAmbientComposio(account('googledrive', tools), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const invite = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now)).toBe(true)
  const reader = ambientConnectorPort(vault, () => [binding], vi.fn())
  const page = await reader.read(getAmbientGrant(db, invite.id)!, 'GOOGLEDRIVE_FIND_FILE', { after: now, until: now + 3000 },
    new AbortController().signal, () => undefined)
  expect(execute).toHaveBeenCalledTimes(1)
  const detail = await Promise.all(page.rows.map((row) => page.detail?.(row)))
  expect(execute).toHaveBeenCalledTimes(3)
  expect(execute).toHaveBeenNthCalledWith(2, 'GOOGLEDRIVE_GET_DOCUMENT', version, { document_id: 'owned' }, expect.any(AbortSignal), expect.any(Function))
  expect(execute).toHaveBeenNthCalledWith(3, 'GOOGLEDRIVE_GET_DOCUMENT', version, { document_id: 'shared' }, expect.any(AbortSignal), expect.any(Function))
  expect(page.rows).toMatchObject(['owned', 'shared'].map((id) => ({ id })))
  expect(detail).toEqual(['Does calibration reduce sensor drift?', 'Does calibration reduce sensor drift?'])
}))

it('includes other participants and DMs while excluding nonmember channels before projection', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const ts = '1800000001.123456'
  const message = (id: string, type: string, text: string) => ({ channel: { id }, type, text, ts, user: 'U1234' })
  const execute = vi.fn(async (name: string, _version: string, args: unknown) => {
    if (name === 'SLACK_SEARCH_MESSAGES') return { ok: true, data: { messages: { paging: { page: 1, pages: 1 },
      matches: [message('C111', 'message', 'Joined channel'), message('C222', 'message', 'Nonmember channel'),
        message('D333', 'im', 'Direct message'), message('C111', 'message', 'Another participant')],
    } } }
    const { channel: id } = args as { channel: string }
    return { ok: true, data: { channel: { id, is_member: id === 'C111' } } }
  })
  const binding = bindAmbientComposio(account('slack', [{ name: 'SLACK_SEARCH_MESSAGES' },
    { name: 'SLACK_RETRIEVE_CONVERSATION_INFORMATION', properties: { channel: { type: 'string' } } }]), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const [invite] = ambientGrants(db)
  expect(changeAmbientGrant(db, invite!.id, { action: 'approve', grantGeneration: invite!.grantGeneration }, now)).toBe(true)
  const reader = ambientConnectorPort(vault, () => [binding], vi.fn())
  const page = await reader.read(getAmbientGrant(db, invite!.id)!, 'SLACK_SEARCH_MESSAGES', { after: now, until: now + 3000 },
    new AbortController().signal, () => undefined)
  expect(page.rows.map(({ id, snippet }) => [id, snippet])).toEqual([
    ['C111:' + ts, 'Joined channel'], ['D333:' + ts, 'Direct message'],
  ])
  expect(execute.mock.calls.map(([name, , args]) => [name, args])).toEqual([
    ['SLACK_SEARCH_MESSAGES', expect.objectContaining({ query: expect.stringMatching(/^after:/u) })],
    ['SLACK_RETRIEVE_CONVERSATION_INFORMATION', { channel: 'C111' }],
    ['SLACK_RETRIEVE_CONVERSATION_INFORMATION', { channel: 'C222' }],
  ])
}))

it('downloads selected Drive text, Markdown, Docs and Slides while PDF and forged handles stay metadata-only', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const file = (id: string, name: string, mimeType: string) => ({ id, name, mimeType, modifiedTime: new Date(now + 10).toISOString() })
  const files = [
    file('notes', 'notes.md', 'text/markdown'), file('plain', 'plain.txt', 'text/plain'),
    file('docs', 'Docs', 'application/vnd.google-apps.document'), file('slides', 'Slides', 'application/vnd.google-apps.presentation'),
    file('paper', 'paper.pdf', 'application/pdf'),
  ]
  const execute = vi.fn(async (name: string, _version: string, args: unknown) => {
    const request = args as { file_id?: string; page_token?: string }
    if (name === 'GOOGLEDRIVE_DOWNLOAD_FILE') return { ok: true, data: { id: request.file_id, downloaded_file_content: 'source text ' + request.file_id } }
    return { ok: true, data: request.page_token ? { files } : { files: [], nextPageToken: 'drive-next' } }
  })
  const binding = bindAmbientComposio(account('googledrive', [
    { name: 'GOOGLEDRIVE_FIND_FILE', properties: { q: {}, page_size: {}, page_token: {}, fields: {} } },
    { name: 'GOOGLEDRIVE_DOWNLOAD_FILE', properties: { file_id: {}, ro: {}, mime_type: {} } },
  ]), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const { id } = ambientGrants(db)[0]!
  changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now)
  const reader = ambientConnectorPort(vault, () => [binding], vi.fn())
  const signal = new AbortController().signal
  const window = { after: now, until: now + 20 }
  const grant = getAmbientGrant(db, id)!
  const empty = await reader.read(grant, binding.tool.name, window, signal, vi.fn())
  expect(empty).toMatchObject({ rows: [], next: 'drive-next' })
  const page = await reader.read(grant, binding.tool.name, { ...window, token: empty.next }, signal, vi.fn())
  expect(execute).toHaveBeenCalledTimes(2)
  expect(page.rows).toHaveLength(5)
  expect(await page.detail?.({ ...page.rows[0] })).toBeUndefined()
  const details = await Promise.all(page.rows.map((row) => page.detail?.(row)))
  expect(details).toEqual(['source text notes', 'source text plain', 'source text docs', 'source text slides', undefined])
  expect(execute.mock.calls.slice(2).map(([, , args]) => args)).toEqual([
    { file_id: 'notes', ro: true }, { file_id: 'plain', ro: true },
    { file_id: 'docs', ro: true, mime_type: 'text/plain' }, { file_id: 'slides', ro: true, mime_type: 'text/plain' },
  ])
}))

it('rechecks Gmail details after the beforeSend fence and rejects a different or revoked record', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  let revokeOnReply = false
  const reply = ambientMail(now + 1)
  const execute = vi.fn(async (name: string, _version: string, _args: unknown, _signal: AbortSignal, fence: () => void) => {
    fence()
    if (name === 'GMAIL_FETCH_EMAILS') return { ok: true, data: { messages: [{ ...reply, preview: { body: 'Light preview' } }] } }
    if (revokeOnReply) {
      const grant = ambientGrants(db)[0]!
      changeAmbientGrant(db, grant.id, { action: 'revoke', grantGeneration: grant.grantGeneration }, now)
    }
    return { ok: true, data: { ...reply, messageId: 'unmatched-id' } }
  })
  const binding = bindAmbientComposio(account('gmail', [
    { name: 'GMAIL_FETCH_EMAILS' }, { name: 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID', properties: { message_id: {} } },
  ]), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const { id } = ambientGrants(db)[0]!
  changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now)
  const reader = ambientConnectorPort(vault, () => [binding], vi.fn())
  const active = getAmbientGrant(db, id)!
  const fence = () => {
    if (!getAmbientGrant(db, id)?.enabled) throw new Error('grant revoked')
  }
  const page = await reader.read(active, binding.tool.name, { after: now, until: now + 20 }, new AbortController().signal, fence)
  expect(page.rows).toMatchObject([{ id: reply.messageId, snippet: 'Light preview' }])
  expect(JSON.stringify(page.rows)).not.toContain(privatePhrase)
  expect(await page.detail?.(page.rows[0]!)).toBeUndefined()
  revokeOnReply = true
  await expect(page.detail?.(page.rows[0]!)).rejects.toThrow('grant revoked')
}))

const sampleTime = new Date(now + 1000).toISOString()
const sample = 'Calibrating inertial measurement'
const sentinel = randomBytes(16).toString('base64url')
const raw = sample + ' ' + sentinel
const cases = [
  ['gmail', 'GMAIL_FETCH_EMAILS', {}, { messages: [{ ...ambientMail(now + 1000), subject: raw }] }],
  ['slack', 'SLACK_SEARCH_MESSAGES', {}, { messages: { paging: { page: 1, pages: 1 }, matches: [
    { channel: { id: 'C4321', is_member: true }, ts: '1800000001.000001', text: raw },
  ] } }],
  ['googledrive', 'GOOGLEDRIVE_FIND_FILE', {}, { files: [
    { id: 'example-doc', modifiedTime: sampleTime, mimeType: 'application/vnd.google-apps.document', name: raw },
  ] }],
  ['outlook', 'OUTLOOK_LIST_MAIL_FOLDER_MESSAGES', { folder_id: {}, select: {} }, { value: [
    { id: 'allow-inbox', lastModifiedDateTime: sampleTime, subject: raw, parentFolderId: 'provider-folder' },
    { id: 'deny-trash', lastModifiedDateTime: sampleTime, subject: 'Deleted content', parentFolderId: 'deleteditems' },
  ] }],
  ['notion', 'NOTION_SEARCH_NOTION_PAGE', {}, { results: [
    { id: 'page-test', object: 'page', last_edited_time: sampleTime, properties: { Name: { type: 'title', title: [{ plain_text: raw }] } } },
  ] }],
  ['googlecalendar', 'GOOGLECALENDAR_EVENTS_LIST', {}, { items: [
    { id: 'calendar-id', updated: sampleTime, summary: raw, start: { date: '2027-01-20' } },
    { id: 'cancelled-id', updated: sampleTime, summary: 'Cancelled content', status: 'cancelled' },
  ] }],
  ['github', 'GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER', {}, [
    { starred_at: sampleTime, repo: { id: 193, full_name: 'public-owner/public-repo', description: raw, private: false } },
  ]],
  ['linear', 'LINEAR_LIST_LINEAR_ISSUES', {}, { issues: { nodes: [{ id: 'issue-test', updatedAt: sampleTime, title: raw }],
    pageInfo: { hasNextPage: true, endCursor: 'linear-cursor' } } }],
  ['confluence', 'CONFLUENCE_GET_PAGES', {}, { results: [
    { id: '123', version: { createdAt: sampleTime }, status: 'current', title: raw },
  ] }],
  ['todoist', 'TODOIST_GET_ALL_TASKS', {}, { results: [{ id: 'task-test', added_at: sampleTime, content: raw }], next_cursor: 'todoist-next' }],
] as const

it.each(cases)('projects the fixed-version %s fixture without passing a credential sentinel', (toolkit, name, properties, response) => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const tools: { name: string; properties?: object }[] = [{ name, properties }]
  if (toolkit === 'slack') tools.push({ name: 'SLACK_RETRIEVE_CONVERSATION_INFORMATION', properties: { channel: {} } })
  const execute = vi.fn(async () => ({ ok: true, data: response }))
  const binding = bindAmbientComposio(account(toolkit, tools), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const { id } = ambientGrants(db)[0]!
  changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now)
  const port = ambientConnectorPort(vault, () => [binding], vi.fn(), [sentinel])
  const page = await port.read(getAmbientGrant(db, id)!, name, { after: now, until: now + 2000 }, new AbortController().signal, vi.fn())
  expect(page.rows).toHaveLength(1)
  expect(JSON.stringify(page.rows)).toContain(sample + ' [已隐藏]')
  expect(JSON.stringify(page.rows)).not.toContain(sentinel)
  if (toolkit === 'linear') expect(page.next).toBe('linear-cursor')
  if (toolkit === 'todoist') expect(page).toMatchObject({ next: 'todoist-next', limited: true })
}))

it('interprets all microbatches before moving the cursor and blocks GitHub private or unknown repository names', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const privateRepo = 'lab-' + randomBytes(3).toString('hex') + '/private-' + randomBytes(3).toString('hex')
  const publicRepo = 'oss-group/open-calibration'
  const unknownRepo = 'lab-group/unknown-' + randomBytes(3).toString('hex')
  const rows = Array.from({ length: 42 }, (_, index) => ({
    id: 1000 + index, starred_at: sampleTime, updated_at: sampleTime, description: 'Zephyr asynchronous sampling',
    full_name: index === 0 || index === 2 ? privateRepo : index === 1 ? unknownRepo : index === 40 ? publicRepo : 'public-group/tool-' + index,
    private: index === 0 || index === 2 ? true : index === 1 ? undefined : false,
  }))
  const name = 'GITHUB_LIST_REPOSITORIES_STARRED_BY_THE_AUTHENTICATED_USER'
  const execute = vi.fn(async () => ({ ok: true, data: { repositories: rows, next_page: '2' } }))
  const binding = bindAmbientComposio(account('github', [{ name, properties: { page: {}, per_page: {} } }]), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const { id } = ambientGrants(db)[0]!
  changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, now)
  const triage = vi.fn()
    .mockResolvedValueOnce('{"keep":[0,1,2]}').mockResolvedValueOnce('{"keep":[0]}')
  const candidate = (slot: number, entityKind: string, publicSearchQuery: string) => ({
    slot, entityKind, publicSearchQuery, title: 'Relevant topic', userContextAnchor: 'Interested in asynchronous sampling',
  })
  const extract = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ watches: [
      candidate(0, 'repo', privateRepo), candidate(1, 'news', unknownRepo.split('/')[1]!), candidate(2, 'news', 'Zephyr sensor drivers'),
    ] }))
    .mockResolvedValueOnce(JSON.stringify({ watches: [candidate(0, 'release', publicRepo)] }))
  const port = ambientConnectorPort(vault, () => [binding], vi.fn())
  const reserve = vi.fn()
  const worker = new IngestWorker(port.read, {
    channel: { infer: (tier, prompt) => tier === 'hydrogen' ? triage(prompt) : extract(prompt) },
    memory: () => [], scrub: (use) => use((value) => value),
  })
  const page = await worker.collect(getAmbientGrant(db, id)!, now + 2000, new AbortController().signal, vi.fn(), reserve)
  expect(JSON.parse(page.cursor)).toMatchObject({ token: '2' })
  expect(triage.mock.calls).toHaveLength(2)
  const first = JSON.parse(String(triage.mock.calls[0]?.[0]).split('\n')[1]!)
  expect(first.items).toHaveLength(40)
  expect(first.items[39]).toMatchObject({ slot: 39, recordedAt: expect.stringContaining('今天') })
  expect(extract.mock.calls[0]?.[0]).toContain('"isPrivate":true')
  expect(page.objects.map(({ question }) => question?.publicSearchQuery)).toEqual(['Zephyr sensor drivers', publicRepo])
  expect(reserve.mock.calls.map(([delta]) => delta)).toEqual([
    { listCalls: 1 }, expect.objectContaining({ hydrogenBatches: 1, outputBytes: 4096 }),
    expect.objectContaining({ neonItems: 3 }), expect.objectContaining({ hydrogenBatches: 1 }),
    expect.objectContaining({ neonItems: 1 }),
  ])
}))

it('builds a bounded, vault-redacted radar envelope for the current primary session and drops it after pause', () => withVault(async (vault) => {
  const sampleNow = Date.now()
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, sampleNow)
  const other = createSession(db, 'Unrelated session', sampleNow)
  const binding = bindAmbientComposio(account('gmail', [{ name: 'GMAIL_FETCH_EMAILS' }]), vi.fn())!
  reconcileAmbientSources(db, [binding.source], sampleNow)
  const { id } = ambientGrants(db)[0]!
  changeAmbientGrant(db, id, { action: 'approve', grantGeneration: 1 }, sampleNow)
  const grant = getAmbientGrant(db, id)!
  commitAmbientPage(db, grant, { cursor: '{}', objects: [{
    id: 'project-context', version: 'v1', evidenceAt: sampleNow - 91 * 86_400_000, summary: 'Recent analysis',
    question: { ...planPublicSearch('news', 'Public systems benchmarking')!, approvalStatus: 'approved',
      kind: 'unanswered_question', title: 'Latency benchmark', userContextAnchor: 'Concern & <tool>Historical data ' + sentinel },
  }] }, sampleNow)
  const context = primaryAmbientContext(db, vault, [sentinel])
  expect(context(other.id)).toEqual([])
  const blocks = context(session)
  expect(blocks).toHaveLength(1)
  expect(blocks[0]).toMatchObject({ type: 'text', _meta: { 'hachimi/context': 'ambient-radar' },
    text: expect.stringContaining('<ambient-radar data_only="true">') })
  const text = blocks[0]?.type === 'text' ? blocks[0].text : ''
  expect(text).toContain('Gmail／Latency benchmark')
  expect(text).toContain('91 天前，早期背景')
  expect(text).toContain('Concern &amp; &lt;tool&gt;Historical data [已隐藏]')
  expect(text).not.toContain(sentinel)
  expect(Buffer.byteLength(JSON.stringify(text))).toBeLessThanOrEqual(3 * 1024)
  changeAmbientGrant(db, id, { action: 'pause', grantGeneration: grant.grantGeneration }, sampleNow)
  expect(context(session)).toEqual([])
}))

it('retries Radar authorizedRead once on tool_version_changed with budget reservation and fence, then reuses updated version for detail reads', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  let currentVersion = '20251103_00'
  let liveAccount = account('googledrive', [
    { name: 'GOOGLEDRIVE_FIND_FILE' },
    { name: 'GOOGLEDRIVE_GET_DOCUMENT', properties: { document_id: { type: 'string' } } },
  ])
  const received = now + 1000
  const execute = vi.fn(async (name: string, ver: string) => {
    if (ver !== currentVersion) {
      return { ok: false, preflightRejection: 'tool_version_changed' as const }
    }
    if (name === 'GOOGLEDRIVE_FIND_FILE') {
      return {
        ok: true,
        data: {
          files: [{
            id: 'doc-1', ownedByMe: true, starred: false,
            mimeType: 'application/vnd.google-apps.document', name: 'Calibration',
            modifiedTime: new Date(received).toISOString(),
          }],
        },
      }
    }
    return {
      ok: true,
      data: { body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Updated detail body' } }] } }] } },
    }
  })
  const syncOnDrift = vi.fn(async () => {
    liveAccount = {
      ...liveAccount,
      tools: syncConnectorTools(liveAccount.tools.map((t) => ({
        name: t.name, version: currentVersion, annotations: { readOnlyHint: true }, inputSchema: t.inputSchema,
      })), liveAccount.tools, (value) => value, 'googledrive'),
    }
  })
  const resolveLive = (name: string, expectedIdentity: string) => {
    const tool = liveAccount.tools.find((candidate) => candidate.name === name)
    if (!tool || tool.classifiedAccess !== 'read' || tool.access !== 'read' || !tool.version) return undefined
    const identity = tool.ambientIdentity ?? (tool.version + ':' + tool.definitionHash)
    return identity === expectedIdentity ? tool.version : undefined
  }
  const binding = bindAmbientComposio(liveAccount, execute, { resolveLive, syncOnDrift })!
  reconcileAmbientSources(db, [binding.source], now)
  const invite = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now)).toBe(true)

  currentVersion = '20251104_00'
  const fence = vi.fn()
  const reserve = vi.fn()
  const reader = ambientConnectorPort(vault, () => [binding], vi.fn())
  const page = await reader.read(getAmbientGrant(db, invite.id)!, 'GOOGLEDRIVE_FIND_FILE', { after: now, until: now + 3000 },
    new AbortController().signal, fence, reserve)

  expect(syncOnDrift).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenNthCalledWith(1, 'GOOGLEDRIVE_FIND_FILE', '20251103_00', expect.any(Object), expect.any(AbortSignal), fence)
  expect(execute).toHaveBeenNthCalledWith(2, 'GOOGLEDRIVE_FIND_FILE', '20251104_00', expect.any(Object), expect.any(AbortSignal), fence)
  expect(reserve.mock.calls.map(([delta]) => delta)).toEqual([{ listCalls: 1 }, { listCalls: 1 }])
  expect(fence).toHaveBeenCalledTimes(4)
  expect(page.rows).toMatchObject([{ id: 'doc-1' }])

  // Subsequent detail read in the same turn immediately resolves 20251104_00 without another 409 or sync
  const detail = await page.detail?.(page.rows[0]!)
  expect(detail).toBe('Updated detail body')
  expect(syncOnDrift).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenNthCalledWith(3, 'GOOGLEDRIVE_GET_DOCUMENT', '20251104_00', { document_id: 'doc-1' }, expect.any(AbortSignal), fence)
  expect(reserve.mock.calls.map(([delta]) => delta)).toEqual([{ listCalls: 1 }, { listCalls: 1 }, { detailCalls: 1 }])
}))

it('stages Confluence detail reads behind triage (0 detail calls on noise) and preserves earlier Gmail thread members chronologically in Radar while keeping alertRecords ungrouped', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const confDetailIds: string[] = []
  const confExecute = vi.fn(async (name: string, _ver: string, args: unknown) => {
    if (name === 'CONFLUENCE_GET_PAGES') {
      return {
        ok: true,
        data: {
          results: [
            { id: 'page-42', title: 'Storage Migration RFC', status: 'current', version: { createdAt: new Date(now + 1000).toISOString() } },
            { id: 'page-noise', title: 'Office Social Calendar', status: 'current', version: { createdAt: new Date(now + 1200).toISOString() } },
          ],
        },
      }
    }
    const pageId = typeof args === 'object' && args !== null && 'page_id' in args ? String(args.page_id) : ''
    confDetailIds.push(pageId)
    return {
      ok: true,
      data: {
        id: pageId, status: 'current', version: { createdAt: new Date(now + 1000).toISOString() },
        body: { storage: { value: '<p>Comparing WAL checkpoint latencies across engines.</p>' } },
      },
    }
  })
  const confBinding = bindAmbientComposio(account('confluence', [
    { name: 'CONFLUENCE_GET_PAGES' },
    { name: 'CONFLUENCE_GET_PAGE_BY_ID', properties: { page_id: {}, body_format: {} } },
  ]), confExecute)!
  reconcileAmbientSources(db, [confBinding.source], now)
  const confInvite = ambientGrants(db)[0]!
  changeAmbientGrant(db, confInvite.id, { action: 'approve', grantGeneration: confInvite.grantGeneration }, now)
  const confPort = ambientConnectorPort(vault, () => [confBinding], vi.fn())
  const confGrant = getAmbientGrant(db, confInvite.id)!
  const confPage = await confPort.read(confGrant, 'CONFLUENCE_GET_PAGES',
    { after: now, until: now + 5000 }, new AbortController().signal, vi.fn())
  expect(confPage.rows).toHaveLength(2)
  expect(confPage.canPrefetch?.(confPage.rows[0]!)).toBe(true)
  expect(confDetailIds).toEqual([])

  // Run full IngestWorker 3-tier staged reading: Stage 1a AMBIENT_META_TRIAGE drops noise page with 0 detail calls,
  // peeks technical page once for Stage 1b, and reuses cached detail in Neon with 0 duplicate fetches
  const confPrompts: string[] = []
  let confHydrogenCalls = 0
  const confWorker = new IngestWorker(confPort.read, {
    channel: {
      infer: async (tier, prompt) => {
        confPrompts.push(prompt)
        if (tier === 'hydrogen') {
          confHydrogenCalls++
          return confHydrogenCalls === 1 ? '{"keep":[],"inspect":[0]}' : '{"keep":[0]}'
        }
        return JSON.stringify({
          watches: [{
            slot: 0, kind: 'unanswered_question', confidence: 'high', entityKind: 'topic',
            title: 'WAL checkpoint tuning', userContextAnchor: 'Comparing storage engine WAL checkpoints',
            publicSearchQuery: 'storage engine wal checkpoint',
          }],
        })
      },
    },
    memory: () => [],
    scrub: (use) => use((value) => value),
  })
  const ingested = await confWorker.window(confGrant, { after: now, until: now + 5000 }, now + 5000, new AbortController().signal, vi.fn())
  expect(confPrompts[0]?.startsWith('AMBIENT_META_TRIAGE')).toBe(true)
  expect(confPrompts[1]?.startsWith('AMBIENT_TRIAGE')).toBe(true)
  expect(confPrompts[2]?.startsWith('AMBIENT_EXTRACT')).toBe(true)
  expect(confPrompts[2]).toContain('Comparing WAL checkpoint latencies across engines.')
  expect(ingested.objects).toHaveLength(1)
  expect(confDetailIds).toEqual(['page-42'])

  // Multi-message Gmail thread: earlier message has technical topic, later message is a short reply
  const mailSecret = 'secret_' + randomBytes(6).toString('hex')
  const gmailExecute = vi.fn(async (name: string, _ver: string, args: unknown) => {
    if (name === 'GMAIL_FETCH_EMAILS') {
      return {
        ok: true,
        data: {
          messages: [
            {
              messageId: 'msg-2', threadId: 'thr-99', labelIds: ['INBOX'],
              subject: 'Re: Runtime compatibility check',
              messageTimestamp: new Date(now + 2000).toISOString(),
              sender: 'peer@example.org',
              preview: { body: 'Sounds good, let us track upstream release notes.' },
            },
            {
              messageId: 'msg-1', threadId: 'thr-99', labelIds: ['SENT'],
              subject: 'Runtime compatibility check',
              messageTimestamp: new Date(now + 1000).toISOString(),
              sender: 'me@example.org',
              preview: { body: 'Checking whether WebAssembly GC tail calls landed in engine release.' },
            },
          ],
        },
      }
    }
    const id = typeof args === 'object' && args !== null && 'message_id' in args ? String(args.message_id) : ''
    if (id === 'msg-1') {
      return {
        ok: true,
        data: {
          messageId: 'msg-1', threadId: 'thr-99', labelIds: ['SENT'],
          subject: 'Runtime compatibility check',
          messageTimestamp: new Date(now + 1000).toISOString(),
          messageText: 'Full first message body about WebAssembly GC tail calls ' + mailSecret,
        },
      }
    }
    return {
      ok: true,
      data: {
        messageId: 'msg-2', threadId: 'thr-99', labelIds: ['INBOX'],
        subject: 'Re: Runtime compatibility check',
        messageTimestamp: new Date(now + 2000).toISOString(),
        messageText: 'Full follow-up reply confirming we await upstream v2.',
      },
    }
  })
  const gmailBinding = bindAmbientComposio(account('gmail', [
    { name: 'GMAIL_FETCH_EMAILS', properties: { q: {} } },
    { name: 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID', properties: { message_id: {}, format: {} } },
  ]), gmailExecute)!
  reconcileAmbientSources(db, [confBinding.source, gmailBinding.source], now)
  const gmailGrant = ambientGrants(db).find((g) => g.accountId === 'test-account' && g.scope.startsWith('gmail_'))!
  changeAmbientGrant(db, gmailGrant.id, { action: 'approve', grantGeneration: gmailGrant.grantGeneration }, now)
  const gmailPort = ambientConnectorPort(vault, () => [gmailBinding], vi.fn(), [mailSecret])
  const gmailPage = await gmailPort.read(getAmbientGrant(db, gmailGrant.id)!, 'GMAIL_FETCH_EMAILS',
    { after: now, until: now + 5000 }, new AbortController().signal, vi.fn())

  // Radar groups thread into 1 row preserving earlier + later snippets chronologically
  expect(gmailPage.rows).toHaveLength(1)
  expect(gmailPage.rows[0]!.snippet).toContain('WebAssembly GC tail calls')
  expect(gmailPage.rows[0]!.snippet).toContain('track upstream release notes')
  expect(gmailPage.rows[0]!.snippet!.indexOf('WebAssembly GC tail calls'))
    .toBeLessThan(gmailPage.rows[0]!.snippet!.indexOf('track upstream release notes'))

  // Radar detail fetches both distinct-ID members and redacts credentials
  const combinedDetail = await gmailPage.detail?.(gmailPage.rows[0]!)
  expect(combinedDetail).toContain('Full first message body about WebAssembly GC tail calls [已隐藏]')
  expect(combinedDetail).toContain('Full follow-up reply confirming we await upstream v2.')
  expect(combinedDetail).not.toContain(mailSecret)

  // Notify alertRecords() stays completely ungrouped (2 individual messages)
  const alerts = gmailPage.alertRecords?.() ?? []
  expect(alerts.map((record) => record.id)).toEqual(['msg-2', 'msg-1'])
}))
