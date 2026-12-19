import { once } from 'node:events'
import { createHash, X509Certificate } from 'node:crypto'
import { chromium } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { createServer as createHttpsServer } from 'node:https'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DesktopFileHandoff } from '../../../../apps/server/src/desktop-daemon/file-handoff.ts'
import { createDesktopDaemonServer } from '../../../../apps/server/src/desktop-daemon/http-server.ts'
import { DesktopScopeController } from '../../../../apps/server/src/desktop-daemon/scope-controller.ts'
import { DesktopVaultTransactionManager } from '../../../../apps/server/src/desktop-daemon/vault-tx.ts'
import { createX11Client } from '../../../../apps/server/src/desktop-daemon/x11-client.ts'
import { waitForCdpEndpoint } from '../../../../apps/server/tests/support/cdp-readiness.ts'

const root = fileURLToPath(new URL('../../../..', import.meta.url))
const certPath = join(root, 'apps/server/tests/fixtures/outbound-tls-cert.pem')
const keyPath = join(root, 'apps/server/tests/fixtures/outbound-tls-key.pem')
export async function startVaultLoginTarget() {
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)])
  const state = {
    submittedUsername: '',
    submittedPassword: '',
    submittedOtp: '',
  }
  const server = createHttpsServer({ cert, key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1')
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const params = new URLSearchParams(body)
      if (url.pathname === '/login' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body>
          <form method="post" action="/step-password">
            <input type="hidden" name="action" value="step1">
            <input id="u" name="username" type="email" autocomplete="username">
            <button id="next" type="submit">Next</button>
          </form>
        </body></html>`)
        return
      }
      if (url.pathname === '/step-password' && req.method === 'POST') {
        state.submittedUsername = params.get('username') ?? ''
        res.writeHead(302, { location: '/password' })
        res.end()
        return
      }
      if (url.pathname === '/password' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body>
          <form method="post" action="/step-otp">
            <input type="hidden" name="action" value="step2">
            <input id="p" name="password" type="password" autocomplete="current-password">
            <button id="go" type="submit">Sign In</button>
          </form>
        </body></html>`)
        return
      }
      if (url.pathname === '/step-otp' && req.method === 'POST') {
        state.submittedPassword = params.get('password') ?? ''
        res.writeHead(302, { location: '/otp' })
        res.end()
        return
      }
      if (url.pathname === '/otp' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html><body>
          <form id="otp-form" method="post" action="/verify">
            <div class="otp-boxes">
              ${Array.from({ length: 6 }, (_, i) => `<input id="d${i}" name="d${i}" type="text" maxlength="1">`).join('')}
            </div>
            <button id="verify" type="submit">Verify</button>
          </form>
        </body></html>`)
        return
      }
      if (url.pathname === '/verify' && req.method === 'POST') {
        state.submittedOtp = Array.from({ length: 6 }, (_, i) => params.get('d' + i) ?? '').join('')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><h1>Login Verified</h1></body></html>')
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('invalid https target address')
  return {
    origin: 'https://127.0.0.1:' + address.port,
    state,
    close: async () => {
      server.close()
      await once(server, 'close')
    },
  }
}

export async function startScopedDesktopDaemon(dir: string, options: { focusStrategy?: 'x11' | 'cdp-direct' } = {}) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  const cert = new X509Certificate(await readFile(certPath))
  const pin = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
  const profile = join(dir, 'chrome')
  const args = ['--remote-debugging-port=0', '--ignore-certificate-errors-spki-list=' + pin]
  const context = await chromium.launchPersistentContext(profile, { args })
    .catch(() => chromium.launchPersistentContext(profile, { args, channel: 'chrome' }))
  let controller: DesktopScopeController | undefined
  let server: ReturnType<typeof createDesktopDaemonServer> | undefined
  async function close() {
    try { await server?.close() }
    finally {
      try { await controller?.close() }
      finally { await context.close() }
    }
  }
  try {
    const cdpEndpoint = await waitForCdpEndpoint(profile, context)
    controller = new DesktopScopeController({
      cdpEndpoint,
      x11: createX11Client({ display: '' }),
      focusStrategy: options.focusStrategy,
      files: new DesktopFileHandoff({ stateDir: join(dir, 'daemon'), humanDownloadsDir: join(dir, 'downloads') }),
    })
    await controller.start()
    const vault = new DesktopVaultTransactionManager(controller)
    server = createDesktopDaemonServer({ controller, vault })
    const address = await server.listen('127.0.0.1', 0)
    return { url: 'http://127.0.0.1:' + address.port + '/mcp', context, controller, vault, close }
  } catch (error) {
    await close()
    throw error
  }
}
