import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startIsolatedProcess } from '../../src/isolated-process.ts'

const root = fileURLToPath(new URL('../../../..', import.meta.url))
const certPath = join(root, 'apps/server/tests/fixtures/outbound-tls-cert.pem')
const keyPath = join(root, 'apps/server/tests/fixtures/outbound-tls-key.pem')
const mcpBin = join(root, 'node_modules/.bin/playwright-mcp')

async function reservePort() {
  const server = createNetServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  server.close()
  await once(server, 'close')
  if (!address || typeof address === 'string') throw new Error('unable to reserve loopback port')
  return address.port
}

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

async function findChromiumExecutable() {
  const { chromium } = await import('@playwright/test')
  const direct = chromium.executablePath()
  if (existsSync(direct)) return direct
  // Playwright `--only-shell` installs `chromium_headless_shell-*` alongside the `.local-browsers` root.
  let browsersDir = dirname(direct)
  while (browsersDir !== dirname(browsersDir) && !browsersDir.endsWith('.local-browsers')) {
    browsersDir = dirname(browsersDir)
  }
  if (existsSync(browsersDir)) {
    const entries = await readdir(browsersDir)
    for (const entry of entries) {
      if (!entry.startsWith('chromium_headless_shell-')) continue
      const subDir = join(browsersDir, entry)
      for (const platformDir of await readdir(subDir)) {
        const candidate = join(subDir, platformDir, 'chrome-headless-shell')
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return direct
}

export async function startRealPlaywrightMcp() {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  const executablePath = await findChromiumExecutable()
  const port = await reservePort()
  const endpoint = 'http://127.0.0.1:' + port + '/mcp'
  const outputDir = await mkdtemp(join(tmpdir(), 'hachimi-pw-mcp-'))
  let logs = ''
  const proc = startIsolatedProcess(mcpBin, [
    '--headless',
    '--isolated',
    '--ignore-https-errors',
    '--no-sandbox',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--output-dir', outputDir,
    '--executable-path', executablePath,
  ], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PLAYWRIGHT_BROWSERS_PATH: '0',
      LANG: 'C.UTF-8',
    },
    onOutput(chunk) {
      logs += chunk
    },
  })
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (proc.child.exitCode !== null) {
      throw new Error('playwright-mcp exited early (' + proc.child.exitCode + '): ' + logs)
    }
    try {
      const response = await fetch(endpoint, { method: 'GET', signal: AbortSignal.timeout(1000) })
      await response.body?.cancel().catch(() => undefined)
      break
    } catch {
      await new Promise((resolve) => {
        /* eslint-disable-next-line hachimi/no-fixed-wait -- poll local MCP HTTP port until listening */
        setTimeout(resolve, 100)
      })
    }
  }
  return {
    url: endpoint,
    logs: () => logs,
    close: async () => {
      await proc.stop()
      await rm(outputDir, { recursive: true, force: true })
    },
  }
}
