import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import {
  desktopResumeResponseSchema,
  desktopViewsResponseSchema,
  desktopWaitsResponseSchema,
  primaryMessageResponseSchema,
} from '@hachimi/protocol'
import { describe, expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { startScopedDesktopDaemon } from './support/scoped-desktop.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const pollOptions = { timeout: 15_000 }

function mcpCall(name: string, args: Record<string, unknown>, expectPrefix: string) {
  return {
    type: 'mcp_call' as const,
    server: 'hachimi_desktop',
    name,
    arguments: args,
    expectPrefix,
  }
}

async function startTransientTakeoverSite() {
  const nonceOnload = randomBytes(6).toString('hex')
  const nonceTransient = randomBytes(6).toString('hex')
  const nonceVerified = randomBytes(6).toString('hex')
  let challengePassed = false
  const challengeWaiters = new Set<() => void>()

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    if (pathname === '/onload-redirect') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end([
        '<!doctype html><html><head><title>Redirecting...</title>',
        '<script>window.onload = () => { window.location.replace("/final-landing") }</script>',
        '</head><body><p>Redirecting...</p></body></html>',
      ].join(''))
      return
    }
    if (pathname === '/final-landing') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end([
        '<!doctype html><html><head><title>Final Landing</title></head>',
        `<body><h1>Final Landing</h1><div id="final-marker">Final-${nonceOnload}</div></body></html>`,
      ].join(''))
      return
    }
    if (pathname === '/transient-challenge') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end([
        '<!doctype html><html><head><title>Just a moment...</title></head>',
        '<body><h1>Checking your browser...</h1>',
        '<script>',
        'window.addEventListener("load", () => {',
        '  fetch("/challenge-pass", { cache: "no-store" })',
        '    .then((resp) => { if (resp.ok) window.location.replace("/leaderboard") })',
        '    .catch(() => {})',
        '})',
        '</script></body></html>',
      ].join(''))
      return
    }
    if (pathname === '/challenge-pass') {
      const finish = () => {
        if (res.writableEnded || res.destroyed) return
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end('{"pass":true}')
      }
      if (challengePassed) {
        finish()
        return
      }
      challengeWaiters.add(finish)
      res.once('close', () => {
        challengeWaiters.delete(finish)
      })
      return
    }
    if (pathname === '/leaderboard') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end([
        '<!doctype html><html><head><title>Leaderboard</title></head>',
        `<body><h1>Leaderboard</h1><div id="rank-1">Rank #1: Model-${nonceTransient}</div></body></html>`,
      ].join(''))
      return
    }
    if (pathname === '/real-challenge') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end([
        '<!doctype html><html><head><title>Verify Human</title></head>',
        '<body><h1>Verify Human</h1>',
        '<button id="verify-btn" onclick="window.location.href=\'/verified\'">Verify Human</button>',
        '</body></html>',
      ].join(''))
      return
    }
    if (pathname === '/verified') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end([
        '<!doctype html><html><head><title>Verified Target</title></head>',
        `<body><h1>Verified Target</h1><div id="verified-marker">Verified-${nonceVerified}</div></body></html>`,
      ].join(''))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试站点端口不可用')

  return {
    origin: `http://127.0.0.1:${address.port}`,
    nonceOnload,
    nonceTransient,
    nonceVerified,
    passChallenge() {
      challengePassed = true
      for (const resolve of [...challengeWaiters]) {
        challengeWaiters.delete(resolve)
        resolve()
      }
    },
    async close() {
      challengeWaiters.clear()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function sendDesktopMessage(
  fixture: Awaited<ReturnType<typeof workbenchFixture>>,
  localId: string,
  text: string,
) {
  const response = await fixture.api('primary/messages', 'POST', { localId, text, desktop: true })
  expect(response.status).toBe(200)
  const parsed = primaryMessageResponseSchema.parse(await response.json())
  if (!parsed.turn) throw new Error('router turn missing')
  return parsed.turn
}

async function waitForDaemonConnected(fixture: Awaited<ReturnType<typeof workbenchFixture>>) {
  await expect.poll(async () => {
    const res = await fixture.api('desktop/views')
    if (res.status !== 200) return false
    return desktopViewsResponseSchema.parse(await res.json()).cdpConnected
  }, pollOptions).toBe(true)
}

describe('desktop takeover transient & human verification E2E', () => {
  it('settles onload redirect automatically and rejects takeover with pageChanged when transient challenge completes before takeover verification', async () => {
    const site = await startTransientTakeoverSite()
    const fixture = await workbenchFixture()
    let daemon: Awaited<ReturnType<typeof startScopedDesktopDaemon>> | undefined
    try {
      const startedDaemon = daemon = await startScopedDesktopDaemon(fixture.isolation.root)
      await fixture.start({
        steps: [],
        variants: [
          {
            channel: 'worker',
            startsWith: '场景一_自动跳转',
            steps: [
              mcpCall('browser_navigate', { url: `${site.origin}/onload-redirect` }, `Page URL: ${site.origin}/final-landing`),
              chunk(`已到达最终页 Final-${site.nonceOnload}`),
            ],
          },
          {
            channel: 'worker',
            startsWith: '场景二_延迟跳转拦截',
            steps: [
              mcpCall('browser_navigate', { url: `${site.origin}/transient-challenge` }, `Page URL: ${site.origin}/transient-challenge`),
              gate('before-takeover-check'),
              mcpCall(
                'browser_request_human_takeover',
                { reason: 'human_verification', summary: 'Cloudflare 人机验证' },
                '{"ok":false,"accepted":false,"pageChanged":true',
              ),
              mcpCall(
                'browser_evaluate',
                { function: '() => document.querySelector("#rank-1")?.textContent ?? ""' },
                `### Result\n"Rank #1: Model-${site.nonceTransient}"`,
              ),
            ],
          },
        ],
      }, { vncPort: 5901, desktopMcpUrl: daemon.url })

      await waitForDaemonConnected(fixture)

      // Worker 1: /onload-redirect settles directly on /final-landing without takeover
      const router1 = await sendDesktopMessage(fixture, 'onload-redirect', '场景一_自动跳转')
      const worker1 = await fixture.workerFor(router1.id)
      await expect.poll(
        async () => (await fixture.tasks()).find((task) => task.id === worker1.id)?.executionStatus,
        pollOptions,
      ).toBe('completed')

      const boot1 = await fixture.bootstrap()
      expect(boot1.tailMessages.map((msg) => msg.text).join('\n')).toContain(`Final-${site.nonceOnload}`)

      // Worker 2: /transient-challenge navigates, stalls at gate, transitions to /leaderboard, then takeover is rejected
      const router2 = await sendDesktopMessage(fixture, 'transient-challenge', '场景二_延迟跳转拦截')
      const worker2 = await fixture.workerFor(router2.id)
      await expect.poll(() => fixture.reached('before-takeover-check'), pollOptions).toBe(true)

      site.passChallenge()
      await expect.poll(async () => {
        const page = startedDaemon.context.pages().find((candidate) => candidate.url() === `${site.origin}/leaderboard`)
        if (!page) return ''
        return await page.locator('#rank-1').textContent().catch(() => '') ?? ''
      }, pollOptions).toContain(`Model-${site.nonceTransient}`)

      await fixture.release('before-takeover-check')
      await expect.poll(
        async () => (await fixture.tasks()).find((task) => task.id === worker2.id)?.executionStatus,
        pollOptions,
      ).toBe('completed')

      const waitsRes = await fixture.api('desktop/waits')
      expect(waitsRes.status).toBe(200)
      expect(desktopWaitsResponseSchema.parse(await waitsRes.json()).waits).toEqual([])

      {
        using db = openDatabase(fixture.isolation.database)
        expect(db.prepare('SELECT count(*) AS total FROM desktop_takeover_waits').get()).toEqual({ total: 0 })
      }

      const boot2 = await fixture.bootstrap()
      const allText = boot2.tailMessages.map((msg) => msg.text).join('\n')
      expect(allText).toContain(`Model-${site.nonceTransient}`)
      expect(allText).toContain('pageChanged":true')
    } finally {
      await fixture.stop()
      await daemon?.close()
      await site.close()
      await fixture.isolation.cleanup()
    }
  }, 45_000)

  it('registers human takeover on stable verification page, lets operator click verify in Chromium, and resumes delivery via POST /api/desktop/resume', async () => {
    const site = await startTransientTakeoverSite()
    const fixture = await workbenchFixture()
    let daemon: Awaited<ReturnType<typeof startScopedDesktopDaemon>> | undefined
    try {
      const startedDaemon = daemon = await startScopedDesktopDaemon(fixture.isolation.root)
      await fixture.start({
        steps: [],
        variants: [
          {
            channel: 'worker',
            startsWith: '<takeover_resume>',
            steps: [
              mcpCall('browser_snapshot', {}, `Page URL: ${site.origin}/verified`),
              chunk(`人工验证已通过 Verified-${site.nonceVerified}`),
            ],
          },
          {
            channel: 'worker',
            startsWith: '场景三_真实人机验证',
            steps: [
              mcpCall('browser_navigate', { url: `${site.origin}/real-challenge` }, `Page URL: ${site.origin}/real-challenge`),
              mcpCall(
                'browser_request_human_takeover',
                { reason: 'human_verification', summary: '请点击验证按钮' },
                '{"ok":true,"accepted":true',
              ),
              chunk('请在云电脑点击验证按钮后继续'),
            ],
          },
        ],
      }, { vncPort: 5901, desktopMcpUrl: daemon.url })

      await waitForDaemonConnected(fixture)

      const routerTurn = await sendDesktopMessage(fixture, 'real-challenge', '场景三_真实人机验证')
      const workerTurn = await fixture.workerFor(routerTurn.id)
      await expect.poll(
        async () => (await fixture.tasks()).find((task) => task.id === workerTurn.id)?.executionStatus,
        pollOptions,
      ).toBe('completed')

      let waitId = ''
      let scopeId = ''
      await expect.poll(async () => {
        const res = await fixture.api('desktop/waits')
        if (res.status !== 200) return 0
        const parsed = desktopWaitsResponseSchema.parse(await res.json())
        const [firstWait] = parsed.waits
        if (parsed.waits.length === 1 && firstWait) {
          waitId = firstWait.id
          scopeId = firstWait.scopeId
          expect(firstWait.reason).toBe('human_verification')
          expect(firstWait.summary).toBe('请点击验证按钮')
        }
        return parsed.waits.length
      }, pollOptions).toBe(1)

      {
        using db = openDatabase(fixture.isolation.database)
        expect(db.prepare('SELECT id, scope_id, reason, status FROM desktop_takeover_waits WHERE id = ?').get(waitId)).toEqual({
          id: waitId,
          scope_id: scopeId,
          reason: 'human_verification',
          status: 'waiting',
        })
      }

      const challengePage = startedDaemon.context.pages().find((candidate) => candidate.url() === `${site.origin}/real-challenge`)
      expect(challengePage).toBeDefined()
      if (!challengePage) throw new Error('Expected /real-challenge page in Chromium')
      await challengePage.locator('#verify-btn').click()
      await challengePage.waitForURL(`${site.origin}/verified`)
      await expect.poll(
        async () => await challengePage.locator('#verified-marker').textContent().catch(() => '') ?? '',
        pollOptions,
      ).toContain(`Verified-${site.nonceVerified}`)

      const resumeRes = await fixture.api('desktop/resume', 'POST', {
        deviceId: 'operator',
        waitId,
        scopeId,
      })
      expect(resumeRes.status).toBe(200)
      const resumed = desktopResumeResponseSchema.parse(await resumeRes.json())
      expect(resumed).toMatchObject({ ok: true, resumed: true })
      expect(resumed.turnId).toBeTruthy()

      await expect.poll(
        async () => (await fixture.tasks()).find((task) => task.id === resumed.turnId)?.executionStatus,
        pollOptions,
      ).toBe('completed')

      const waitsAfterRes = await fixture.api('desktop/waits')
      expect(waitsAfterRes.status).toBe(200)
      expect(desktopWaitsResponseSchema.parse(await waitsAfterRes.json()).waits).toEqual([])

      {
        using db = openDatabase(fixture.isolation.database)
        expect(db.prepare('SELECT id, status, resumed_turn_id FROM desktop_takeover_waits WHERE id = ?').get(waitId)).toEqual({
          id: waitId,
          status: 'resumed',
          resumed_turn_id: resumed.turnId,
        })
      }

      const bootAfter = await fixture.bootstrap()
      expect(bootAfter.tailMessages.map((msg) => msg.text).join('\n')).toContain(`Verified-${site.nonceVerified}`)
    } finally {
      await fixture.stop()
      await daemon?.close()
      await site.close()
      await fixture.isolation.cleanup()
    }
  }, 45_000)
})
