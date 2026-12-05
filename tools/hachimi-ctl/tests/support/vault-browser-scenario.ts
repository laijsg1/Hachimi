import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { vaultEntrySchema } from '@hachimi/protocol'
import { expect, vi } from 'vitest'
import { openDatabase } from '../../../../apps/server/src/db/database.ts'
import { latestVersion } from '../../../../apps/server/src/db/migrations.ts'
import { generateTotp } from '../../../../apps/server/src/security/totp.ts'
import { answerApns, localApns } from './apns.ts'
import { appsGateway } from './apps-gateway.ts'
import { startScopedDesktopDaemon } from './scoped-desktop.ts'
import { chunk, workbenchFixture } from './workbench.ts'

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const wait = { timeout: 12_000 }

function call(name: string, args: object, expect: string, capture = false) {
  return { type: 'mcp_call', server: 'hachimi_desktop', name, arguments: args, expect, capture }
}

export async function auditVaultBrowser() {
  await using cleanup = new AsyncDisposableStack()
  const apns = await localApns((_request, stream) => answerApns(stream, 200))
  cleanup.defer(() => apns.close())
  const fixture = await workbenchFixture(apns.url)
  cleanup.defer(() => fixture.isolation.cleanup())
  const daemon = await startScopedDesktopDaemon(fixture.isolation.root)
  cleanup.defer(() => daemon.close())
  cleanup.defer(() => fixture.stop().then(() => {}))
  const suffix = randomBytes(4).toString('hex')
  const origin = 'https://vault-' + suffix + '.example.test'
  const phishing = 'https://other-' + suffix + '.example.test'
  await daemon.context.route('**/login*', (route) => route.fulfill({ contentType: 'text/html', body: `
    <form method="post" action="/login">
      <input id="user" type="email" autocomplete="username">
      <input id="pin" type="password" autocomplete="current-password">
      <input id="oneTime" type="text" autocomplete="one-time-code">
      <button id="submit" onclick="this.dataset.clicked='yes'; event.preventDefault()">Sign in</button>
    </form>
  ` }))
  const password = 'pw_' + randomBytes(19).toString('hex') + ' !'
  const seed = Array.from(randomBytes(32), (byte) => alphabet[byte % alphabet.length]).join('')
  const grouped = seed.toLowerCase().match(/.{4}/gu)!.join(' - ')
  let output = ''
  const pageAt = (url: string) => {
    const page = daemon.context.pages().find(candidate => candidate.url() === url)
    if (!page) throw new Error('Expected scoped login page')
    return page
  }
  const navigate = (url: string) => ({ ...call('browser_navigate', { url }, ''), expectPrefix: 'Page URL: ' + url })
  const fill = daemon.vault.fill.bind(daemon.vault)
  const fills = vi.spyOn(daemon.vault, 'fill')
  const { root, database } = fixture.isolation
  const options = await appsGateway(root, 'https://mcp.test')
  await fixture.start({ steps: [] }, { ...options, onOutput: (data) => { output += data },
    vncPort: 5901, desktopMcpUrl: daemon.url, localMode: true, localAgyHome: join(root, 'agy-home'), requireAgyProfile: true })
  const v1 = await fixture.socket(1, 'background')
  const v2 = await fixture.socket(2, 'background')
  expect((await fixture.api('push-tokens', 'POST', { token: 'vault-browser-device' })).status).toBe(204)
  const username = 'person@example.org'
  const label = 'Browser login'
  const entry = await fixture.api('vault/entries', 'POST', { kind: 'login', label, username, siteOrigin: origin + '/login', password, totpSeed: grouped })
  expect(entry.status).toBe(201)
  const { id: credentialId } = vaultEntrySchema.parse(await entry.json())
  const listing = [{ id: credentialId, label, site: origin, username, hasTotp: true }]
  const prefix = '### Result\n"[已隐藏]|[已隐藏]"'
  await writeFile(join(root, 'scenario.json'), JSON.stringify({ steps: [], variants: [
    { channel: 'worker', startsWith: '浏览器填写凭据', steps: [
      navigate(origin + '/login'),
      call('list_vault_logins', {}, JSON.stringify(listing)),
      call('browser_fill_vault_login', { credentialId, passwordSelector: '#pin', submitSelector: '#submit' },
        JSON.stringify({ filled: true, step: 'both', origin, hasTotp: true })),
      { ...call('browser_fill_vault_totp', { credentialId }, '', true), expectPrefix: '{"filled":true,"expiresInSeconds":' },
      { ...call('browser_evaluate', { function: "() => document.querySelector('#pin').value + '|' + document.querySelector('#oneTime').value" }, '', true),
        expectPrefix: prefix },
    ] },
    ...['钓鱼域名', '切换页面'].map((text) => ({ channel: 'worker', startsWith: text, steps: [
      navigate((text === '钓鱼域名' ? phishing : origin) + '/login?' + encodeURIComponent(text)),
      call('browser_fill_vault_login', { credentialId }, text === '钓鱼域名' ? 'HTTP 403' : 'HTTP 409'),
      chunk('禁止错源填充'),
    ] })),
  ] }))
  async function drive(localId: string, text: string) {
    const response = await fixture.api('primary/messages', 'POST', { localId, text, desktop: true })
    expect(response.status).toBe(200)
    const { turn } = await response.json()
    await expect.poll(async () => (await fixture.workerFor(turn.id)).executionStatus, wait).toBe('completed')
    expect((await fixture.bootstrap()).pendingPermissions).toEqual([])
  }
  const started = Date.now()
  await drive('login', '浏览器填写凭据')
  const page = pageAt(origin + '/login')
  const observed = await page.locator('#oneTime').inputValue()
  expect(observed).toMatch(/^\d{6}$/u)
  expect([generateTotp(seed, started).code, generateTotp(seed).code]).toContain(observed)
  expect(await page.locator('#user').inputValue()).toBe(username)
  expect(await page.locator('#pin').inputValue()).toBe(password)
  expect(await page.locator('#submit').getAttribute('data-clicked')).toBe('yes')
  expect(fills).toHaveBeenCalledTimes(2)
  await drive('phishing', '钓鱼域名')
  expect(fills).toHaveBeenCalledTimes(2)
  const foreignPage = pageAt(phishing + '/login?' + encodeURIComponent('钓鱼域名'))
  expect(await foreignPage.locator('#pin').inputValue()).toBe('')
  fills.mockImplementationOnce(async params => {
    await pageAt(origin + '/login?' + encodeURIComponent('切换页面')).goto(phishing + '/login?race')
    return fill(params)
  })
  await drive('race', '切换页面')
  expect(fills).toHaveBeenCalledTimes(3)
  const racedPage = pageAt(phishing + '/login?race')
  for (const selector of ['#pin', '#user', '#oneTime']) expect(await racedPage.locator(selector).inputValue()).toBe('')

  const report = (await fixture.bootstrap()).tailMessages.flatMap(({ attachments }) => attachments)
    .find(({ name }) => name === 'browser_evaluate.txt')
  expect(report).toBeDefined()
  const reportResponse = await fetch(fixture.url() + report!.url, { headers: fixture.headers })
  expect(reportResponse.status).toBe(200)
  const reportBody = await reportResponse.text()
  expect(reportBody).toContain(prefix)
  await expect.poll(() => JSON.stringify(apns.requests), wait).toContain('"kind":"done"')
  using db = openDatabase(database)
  expect(db.prepare('SELECT count(*) AS total FROM permission_requests').get()).toEqual({ total: 0 })
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
  const wirePath = join(root, 'agy-acp-wire.jsonl')
  const wire = await readFile(wirePath, 'utf8')
  const prompts = wire.trim().split('\n').map((line) => JSON.parse(JSON.parse(line).line))
    .filter(({ method }) => method === 'session/prompt')
  expect(prompts.length).toBeGreaterThan(0)
  const wal = await readFile(database + '-wal')
  expect(wal.length).toBeGreaterThan(0)
  const surfaces = {
    prompts: [JSON.stringify(prompts)], acp: [wire], sqliteWal: [await readFile(database), wal],
    websocket: [JSON.stringify([v1.rawFrames, v2.rawFrames])], apns: [JSON.stringify(apns.requests)],
    reports: [reportBody], stderr: [output, await readFile(wirePath + '.stderr'), await readFile(join(root, 'agy-stderr.log'))],
  }
  expect(v2.frames.some(({ type }) => type === 'message.created')).toBe(true)
  expect(v2.frames.some(({ type }) => type === 'permission.updated')).toBe(false)
  for (const [surface, values] of Object.entries(surfaces)) {
    for (const bytes of values) for (const secret of [password, seed, grouped]) expect(Buffer.from(bytes).includes(secret), surface).toBe(false)
  }
  expect(reportBody).not.toContain(observed)
  expect(wire).not.toContain(observed)
}
