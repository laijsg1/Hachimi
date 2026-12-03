import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { vaultEntrySchema } from '@hachimi/protocol'
import { expect } from 'vitest'
import { openDatabase } from '../../../../apps/server/src/db/database.ts'
import { generateTotp } from '../../../../apps/server/src/security/totp.ts'
import { answerApns, localApns } from './apns.ts'
import { appsGateway } from './apps-gateway.ts'
import { startPlaywrightMcpFixture } from './playwright-mcp.ts'
import { chunk, workbenchFixture } from './workbench.ts'

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const wait = { timeout: 12_000 }

function call(name: string, args: object, expect: string, capture = false) {
  return { type: 'mcp_call', server: 'hachimi_desktop', name, arguments: args, expect, capture }
}

export async function auditVaultBrowser() {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }))
  const page = await browser.newPage()
  const suffix = randomBytes(4).toString('hex')
  const origin = 'https://vault-' + suffix + '.example.test'
  const phishing = 'https://other-' + suffix + '.example.test'
  await page.route('**/login', (route) => route.fulfill({ contentType: 'text/html', body: `
    <form method="post" action="/login">
      <input id="user" type="email" autocomplete="username">
      <input id="pin" type="password" autocomplete="current-password">
      <input id="oneTime" type="text" autocomplete="one-time-code">
      <button id="submit" onclick="this.dataset.clicked='yes'; event.preventDefault()">Sign in</button>
    </form>
  ` }))
  const apns = await localApns((_request, stream) => answerApns(stream, 200))
  const fixture = await workbenchFixture(apns.url)
  const password = 'pw_' + randomBytes(19).toString('hex') + ' !'
  const seed = Array.from(randomBytes(32), (byte) => alphabet[byte % alphabet.length]).join('')
  const grouped = seed.toLowerCase().match(/.{4}/gu)!.join(' - ')
  let output = ''
  let navigateBeforeFill = false
  const mcp = await startPlaywrightMcpFixture({
    async evaluate(expression) {
      if (navigateBeforeFill && expression.includes('fillVaultPage')) await page.goto(phishing + '/login')
      const result: unknown = await page.evaluate('(' + expression + ')()')
      return { content: [{ type: 'text', text: '### Result\n' + JSON.stringify(result) + '\n### Ran Playwright code\n' + expression }] }
    },
  })
  try {
    const { root, database } = fixture.isolation
    const options = await appsGateway(root, 'https://mcp.test')
    await fixture.start({ steps: [] }, { ...options, onOutput: (data) => { output += data },
      vncPort: 5901, desktopMcpUrl: mcp.url, localMode: true, localAgyHome: join(root, 'agy-home'), requireAgyProfile: true })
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
        call('list_vault_logins', {}, JSON.stringify(listing)),
        call('browser_fill_vault_login', { credentialId, passwordSelector: '#pin', submitSelector: '#submit' },
          JSON.stringify({ filled: true, step: 'both', origin, hasTotp: true })),
        { ...call('browser_fill_vault_totp', { credentialId }, '', true), expectPrefix: '{"filled":true,"expiresInSeconds":' },
        { ...call('browser_evaluate', { function: "() => document.querySelector('#pin').value + '|' + document.querySelector('#oneTime').value" }, '', true),
          expectPrefix: prefix },
      ] },
      ...['钓鱼域名', '切换页面'].map((text) => ({ channel: 'worker', startsWith: text, steps: [
        call('browser_fill_vault_login', { credentialId }, 'HTTP 403'),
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
    await page.goto(origin + '/login')
    const started = Date.now()
    await drive('login', '浏览器填写凭据')
    const observed = await page.locator('#oneTime').inputValue()
    expect(observed).toMatch(/^\d{6}$/u)
    expect([generateTotp(seed, started).code, generateTotp(seed).code]).toContain(observed)
    expect(await page.locator('#user').inputValue()).toBe(username)
    expect(await page.locator('#pin').inputValue()).toBe(password)
    expect(await page.locator('#submit').getAttribute('data-clicked')).toBe('yes')
    expect(mcp.calls()).toHaveLength(5)
    await page.goto(phishing + '/login')
    await drive('phishing', '钓鱼域名')
    expect(mcp.calls()).toHaveLength(6)
    expect(JSON.stringify(mcp.calls().at(-1))).not.toContain(password)
    expect(await page.locator('#pin').inputValue()).toBe('')
    await page.goto(origin + '/login')
    navigateBeforeFill = true
    await drive('race', '切换页面')
    expect(page.url()).toBe(phishing + '/login')
    expect(await page.locator('#pin').inputValue()).toBe('')
    expect(await page.locator('#user').inputValue()).toBe('')
    expect(await page.locator('#oneTime').inputValue()).toBe('')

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
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 23 })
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
  } finally {
    await fixture.close()
    await Promise.all([browser.close(), apns.close(), mcp.close()])
  }
}
