import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Page } from '@playwright/test'

export const fixtureOrigin = (nonce: string) => 'https://vault-' + nonce + '.invalid'
export const fixtureBootstrap = (nonce: string) => 'data:text/html,' + encodeURIComponent('<title>' + nonce + '</title>')

export function submissionDigest(username: string, password: string, otp: string) {
  return createHash('sha256').update(JSON.stringify([username, password, otp])).digest('hex')
}

// Serve only this disposable page. The browser sees HTTPS form navigations without installing
// a test CA, changing certificate validation, or sending synthetic credentials to a network site.
async function serveVaultForms(page: Page, origin: string) {
  let username = ''
  let password = ''
  await page.route(origin + '/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const fields = new URLSearchParams(request.postData() ?? '')
    let body: string
    if (path === '/login' && request.method() === 'GET') {
      body = '<form method="post" action="/password"><input name="action" type="hidden"><input id="u" name="u" type="email"><button id="next">Next</button></form>'
    } else if (path === '/password' && request.method() === 'POST') {
      username = fields.get('u') ?? ''
      body = '<form method="post" action="/otp"><input id="p" name="p" type="password"><button id="go">Go</button></form>'
    } else if (path === '/otp' && request.method() === 'POST') {
      password = fields.get('p') ?? ''
      const digits = Array.from({ length: 6 }, (_, i) => '<input maxlength="1" name="d' + i + '">').join('')
      body = '<form method="post" action="/done">' + digits + '<button id="verify">Verify</button></form>'
    } else if (path === '/done' && request.method() === 'POST') {
      const otp = Array.from({ length: 6 }, (_, i) => fields.get('d' + i) ?? '').join('')
      body = '<output>' + submissionDigest(username, password, otp) + '</output>'
    } else {
      await route.fulfill({ status: 404, body: '' })
      return
    }
    await route.fulfill({ contentType: 'text/html', headers: { 'cache-control': 'no-store' }, body })
  })
}

// Only hachimi-desk can reach CDP. This peer supplies fixture HTTP responses solely to
// the nonce-marked tab. hachimi-gw performs every Worker and Vault operation via the daemon.
export async function serveVpsVaultFixture(nonce: string) {
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.connectOverCDP('http://127.0.0.1:9222', { noDefaults: true, timeout: 5000 })
  try {
    const bootstrap = fixtureBootstrap(nonce)
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      const page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url() === bootstrap)
      if (!page) { await delay(100); continue }
      await serveVaultForms(page, fixtureOrigin(nonce))
      await page.evaluate(() => { document.title = 'fixture-ready' })
      await page.waitForEvent('close', { timeout: 90_000 })
      return
    }
    throw new Error('vault_fixture_window_not_found')
  } finally {
    await browser.close()
  }
}
