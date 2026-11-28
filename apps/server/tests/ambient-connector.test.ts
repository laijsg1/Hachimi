import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../src/db/ambient.ts'
import { openDatabase } from '../src/db/database.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { ambientConnectorPort, bindAmbientComposio } from '../src/services/ambient-composio.ts'
import { IngestWorker } from '../src/services/ambient-ingest.ts'
import { starredSentScope } from '../src/services/ambient-sources.ts'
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
  const page = await new IngestWorker(port.read).collect(enabled, now + 3000, signal, fence)
  expect(page.objects).toHaveLength(1)
  expect(execute).toHaveBeenCalledExactlyOnceWith('GMAIL_FETCH_EMAILS', version, {
    user_id: 'me', query: expect.stringMatching(/^in:sent after:/u), max_results: 20, verbose: true, include_payload: true,
  }, signal, fence)
  expect(JSON.stringify(execute.mock.calls)).not.toContain(privatePhrase)

  expect(changeAmbientGrant(db, enabled.id, { action: 'restrict', grantGeneration: enabled.grantGeneration }, now + 4000, binding.source)).toBe(true)
  reconcileAmbientSources(db, [binding.source], now + 4001)
  const narrow = getAmbientGrant(db, enabled.id)!
  expect(narrow).toMatchObject({ scope: starredSentScope, enabled: false, lastStatus: 'invited', grantGeneration: enabled.grantGeneration + 1 })
  received = now + 5000
  expect(changeAmbientGrant(db, enabled.id, { action: 'approve', grantGeneration: narrow.grantGeneration }, now + 4001)).toBe(true)
  await expect(new IngestWorker(port.read).collect(getAmbientGrant(db, enabled.id)!, now + 7000, signal, fence))
    .resolves.toMatchObject({ objects: [] })
  expect(execute.mock.calls.at(-1)).toEqual(['GMAIL_FETCH_EMAILS', version, {
    user_id: 'me', query: expect.stringMatching(/^in:sent is:starred after:/u), max_results: 20, verbose: true, include_payload: true,
  }, signal, fence])
}))

it('reads only shortlisted owned starred plain Google Docs through exact registered tool versions', () => withVault(async (vault) => {
  using db = openDatabase(':memory:')
  const file = (id: string, ownedByMe: boolean, starred: boolean) => ({ id, ownedByMe, starred,
    mimeType: 'application/vnd.google-apps.document', name: 'arXiv:2511.04321', modifiedTime: new Date(now + 1000).toISOString() })
  const execute = vi.fn(async (name: string) => ({
    ok: true, data: name === 'GOOGLEDRIVE_FIND_FILE'
      ? { files: [file('allowed', true, true), file('unowned', false, true), file('unstarred', true, false)] }
      : { body: { content: [{ paragraph: { elements: [{ textRun: { content: 'Does calibration reduce sensor drift?' } }] } }] } },
  }))
  const tools = [{ name: 'GOOGLEDRIVE_FIND_FILE' }, { name: 'GOOGLEDRIVE_GET_DOCUMENT', properties: { document_id: { type: 'string' } } }]
  expect(bindAmbientComposio(account('googledrive', tools.slice(0, 1)), execute)).toBeUndefined()
  const binding = bindAmbientComposio(account('googledrive', tools), execute)!
  reconcileAmbientSources(db, [binding.source], now)
  const invite = ambientGrants(db)[0]!
  expect(changeAmbientGrant(db, invite.id, { action: 'approve', grantGeneration: invite.grantGeneration }, now)).toBe(true)
  const reader = ambientConnectorPort(vault, () => [binding], vi.fn())
  const page = await new IngestWorker(reader.read).collect(getAmbientGrant(db, invite.id)!, now + 3000,
    new AbortController().signal, () => undefined)
  expect(execute).toHaveBeenCalledTimes(2)
  expect(execute).toHaveBeenNthCalledWith(2, 'GOOGLEDRIVE_GET_DOCUMENT', version, { document_id: 'allowed' }, expect.any(AbortSignal), expect.any(Function))
  expect(page.objects).toMatchObject([{ id: 'allowed', question: { entityId: '2511.04321', approvalStatus: 'pending_approval' } }])
}))
