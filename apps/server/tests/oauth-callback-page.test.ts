import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, test } from 'vitest'
import { oauthCallback, oauthCallbackPath } from '../src/http/apps.ts'
import type { Gateway } from '../src/services/gateway.ts'

function extractStyle(html: string) {
  const match = /<style>([\s\S]*?)<\/style>/u.exec(html)
  return match?.[1] ?? null
}

async function startCallbackServer(complete: (callbackUrl: string) => Promise<void>) {
  const apps = { complete } as unknown as Gateway['apps']
  const server = createServer((request, response) => {
    void oauthCallback(request, response, apps)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}${oauthCallbackPath}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}

describe('oauthCallback page', () => {
  const closers: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (closers.length) await closers.pop()!()
  })

  test('renders self-contained success page with strict CSP hash and semantic heading', async () => {
    const received: string[] = []
    const server = await startCallbackServer(async (url) => {
      received.push(url)
    })
    closers.push(server.close)

    const response = await fetch(server.url + '?state=test_state_value&code=abc', {
      headers: { 'accept-language': 'zh-CN,zh;q=0.9' },
    })
    const html = await response.text()
    const style = extractStyle(html)

    expect(response.status).toBe(200)
    expect(received).toHaveLength(1)
    expect(received[0]).toContain(oauthCallbackPath + '?state=test_state_value&code=abc')

    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')

    expect(style).not.toBeNull()
    const expectedHash = createHash('sha256').update(style!).digest('base64')
    const csp = response.headers.get('content-security-policy')
    expect(csp).toBe(`default-src 'none'; style-src 'sha256-${expectedHash}'; frame-ancestors 'none'; base-uri 'none'`)
    expect(csp).not.toContain('unsafe-inline')

    expect(html).toContain('<html lang="zh-CN">')
    expect(html).toContain('<meta name="viewport"')
    expect(html).toContain('<title>应用授权已完成</title>')
    expect(html).toMatch(/<h1[^>]*>应用授权已完成<\/h1>/u)
    expect(html).toContain('可关闭此页并返回 Hachimi。')
    expect(html).toContain('data-state="success"')
    expect(html).toContain('class="mascot mascot-success"')
    expect(html).not.toMatch(/<script|https?:\/\/|data:|\sstyle=/iu)
  })

  test('renders self-contained error page without reflecting untrusted query input', async () => {
    const server = await startCallbackServer(async () => {
      throw new Error('apps_oauth_callback_invalid')
    })
    closers.push(server.close)

    const payload = '<script>alert(1)</script>'
    const response = await fetch(server.url + '?state=' + encodeURIComponent(payload) + '&error=access_denied', {
      headers: { 'accept-language': 'zh-CN' },
    })
    const html = await response.text()
    const style = extractStyle(html)

    expect(response.status).toBe(400)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')

    expect(style).not.toBeNull()
    const expectedHash = createHash('sha256').update(style!).digest('base64')
    expect(response.headers.get('content-security-policy')).toBe(
      `default-src 'none'; style-src 'sha256-${expectedHash}'; frame-ancestors 'none'; base-uri 'none'`,
    )

    expect(html).toContain('<title>应用授权无效或已过期</title>')
    expect(html).toMatch(/<h1[^>]*>应用授权无效或已过期<\/h1>/u)
    expect(html).toContain('可关闭此页并返回 Hachimi')
    expect(html).toContain('data-state="error"')
    expect(html).toContain('class="mascot mascot-error"')
    expect(html).not.toContain(payload)
    expect(html).not.toContain('access_denied')
    expect(html).not.toContain('apps_oauth_callback_invalid')
    expect(html).not.toMatch(/<script|https?:\/\/|data:|\sstyle=/iu)
  })

  test('renders localized English pixel-cat callback page for English Accept-Language', async () => {
    const server = await startCallbackServer(async () => {})
    closers.push(server.close)

    const response = await fetch(server.url + '?state=en_test&code=ok', {
      headers: { 'accept-language': 'en-US,en;q=0.9' },
    })
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('<html lang="en">')
    expect(html).toContain('<title>App Authorization Complete</title>')
    expect(html).toContain('You can close this page and return to Hachimi.')
    expect(html).toContain('class="mascot mascot-success"')
  })
})
