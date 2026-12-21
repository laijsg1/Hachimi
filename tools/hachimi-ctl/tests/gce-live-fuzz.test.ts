import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import type { request as requestHttps } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { listFindings } from '../src/fuzz-report-bug.ts'
import { recordRaceIssue } from '../src/live-fuzz-race.ts'
import { startModelRelay } from '../src/gce-live-fuzz.ts'

it('only relays authenticated completions to the fixed provider, replacing the disposable token', async () => {
  const requests: unknown[] = []
  const server = createServer((req, res) => {
    requests.push([req.url, req.headers.authorization])
    res.end('ok')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port')
  const send = ((url: URL, options, callback) => request(
    new URL(url.pathname, 'http://127.0.0.1:' + address.port), options, callback,
  )) as typeof requestHttps
  const relay = await startModelRelay('https://provider.invalid/v4/', 'provider-key', send)
  try {
    const endpoint = relay.baseUrl + '/chat/completions'
    const headers = { authorization: 'Bearer ' + relay.token }
    expect((await fetch(endpoint, { headers })).status).toBe(403)
    expect((await fetch(endpoint, { method: 'POST' })).status).toBe(403)
    expect((await fetch(endpoint + '/extra', { headers, method: 'POST' })).status).toBe(403)
    expect(await (await fetch(endpoint, { method: 'POST', headers, body: '{}' })).text()).toBe('ok')
    expect(requests).toEqual([['/v4/chat/completions', 'Bearer provider-key']])
  } finally {
    relay.close()
    server.close()
  }
})

it('counts distinct upstream assistant answers and completed tasks, excluding receipts and private text', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'proxy-test-'))
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (typeof address === 'string' || !address) throw new Error('No address')
  const script = new URL('../skills/ui-stateful-fuzzer/scripts/fuzz-proxy.mjs', import.meta.url)
  const { startFuzzProxy } = await import(script.href)
  const proxy = await startFuzzProxy({ baseDir, target: 'http://127.0.0.1:' + address.port, rewriteHost: true })
  const client = new WebSocket(proxy.proxyUrl.replace('http:', 'ws:') + '/ws')
  try {
    const [upstream] = await once(server, 'connection')
    const answer = { id: 'a', turnId: 'task', role: 'assistant', text: 'private answer' }
    const frames = [
      { type: 'message.created', message: { ...answer, id: 'b', turnId: 'other', kind: 'receipt' } },
      { type: 'message.created', message: { ...answer, id: 'c', turnId: 'other', role: 'user' } },
      { type: 'task.updated', task: { id: 'other', executionStatus: 'completed' } },
      { type: 'message.created', message: { ...answer, turnId: 'failed' } },
      { type: 'task.updated', task: { id: 'failed', executionStatus: 'failed' } },
      { type: 'message.created', message: answer },
      { type: 'message.created', message: answer },
      { type: 'task.updated', task: { id: 'task', executionStatus: 'completed' } },
    ]
    for (const frame of frames) {
      const received = once(client, 'message')
      upstream.send(JSON.stringify(frame))
      await received
    }
    const report = await (await fetch(proxy.controlUrl + '/export', { headers: { 'x-fuzz-token': proxy.controlToken } })).json()
    expect(report).toMatchObject({ assistantReplies: 1, completedTurns: 2 })
    expect(JSON.stringify(report)).not.toContain('private answer')
  } finally {
    client.terminate()
    await proxy.close()
    server.close()
    await rm(baseDir, { recursive: true, force: true })
  }
})

it('samples only visible controls and credits the next real click on the chosen element once', async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }))
  const baseDir = await mkdtemp(join(tmpdir(), 'draw-test-'))
  const script = new URL('../skills/ui-stateful-fuzzer/scripts/fuzz-proxy.mjs', import.meta.url)
  const { startFuzzProxy } = await import(script.href)
  const proxy = await startFuzzProxy({ baseDir, staticDir: baseDir, target: 'http://127.0.0.1:1', seed: 12345 })
  try {
    const labels = Array.from({ length: 3 }, () => 'Item ' + crypto.randomUUID().slice(0, 8))
    await writeFile(join(baseDir, 'index.html'), `<!DOCTYPE html><html><head></head><body>
      <button hidden>hidden</button><button disabled>disabled</button>
      <button style="opacity:0">transparent</button><button style="position:absolute;left:-400px">outside</button>
      <input type=password><a href="https://example.org">external</a>
      <button style="position:absolute;top:200px">covered</button>
      <div style="position:absolute;top:200px;width:200px;height:50px"></div>
      ${labels.map(label => '<button style="display:block"><span>' + label + '</span></button>').join('')}
      </body></html>`)
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    await page.goto(proxy.proxyUrl)
    const draw = () => page.evaluate<{ index: number, count: number, label: string, x: number, y: number }>(
      'window.__uiFuzzDraw()')
    const getTrace = async () => (await fetch(proxy.controlUrl + '/export', {
      headers: { 'x-fuzz-token': proxy.controlToken },
    })).json()
    const first = await draw()
    expect(first).toMatchObject({ count: 3, index: 2, label: labels[2] })
    await page.mouse.click(first.x, first.y)
    await page.mouse.click(first.x, first.y)
    expect((await draw()).index).toBe(0)
    await page.mouse.click(first.x, first.y)
    const third = await draw()
    expect(third.index).toBe(1)
    await page.getByText(third.label).evaluate(el => (el as HTMLElement).click())
    await draw()
    const fifth = await draw()
    await page.mouse.click(fifth.x, fifth.y)
    await expect.poll(async () => (await getTrace()).totalActions).toBe(4)
    const trace = await getTrace()
    expect(trace.sampling.seed).toBe(12345)
    expect(trace.sampling.draws.map((d: { index: number }) => d.index)).toEqual([2, 0, 1, 2, 1])
    expect(trace.actions.map((a: { draw?: number }) => a.draw)).toEqual([1, undefined, undefined, 5])
    expect(trace.matchedDraws).toBe(2)
  } finally {
    await browser.close()
    await proxy.close()
    await rm(baseDir, { recursive: true, force: true })
  }
}, 25_000)

it('preserves pendingDraw across synthetic clicks, counts file-input delegation once, and samples option/checkbox roles', async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }))
  const baseDir = await mkdtemp(join(tmpdir(), 'draw-roles-test-'))
  const script = new URL('../skills/ui-stateful-fuzzer/scripts/fuzz-proxy.mjs', import.meta.url)
  const { startFuzzProxy } = await import(script.href)
  const proxy = await startFuzzProxy({ baseDir, staticDir: baseDir, target: 'http://127.0.0.1:1', seed: 42 })
  try {
    await writeFile(join(baseDir, 'index.html'), `<!DOCTYPE html><html><body>
      <button id="attach" style="display:block">Add attachment</button>
      <input id="file" type="file" hidden>
      <div role="option" style="display:block;width:120px;height:30px">Option A</div>
      <div role="checkbox" style="display:block;width:120px;height:30px">Check B</div>
      <script>
        document.getElementById('attach').addEventListener('click', () => {
          document.getElementById('file').click();
        });
      </script>
      </body></html>`)
    const page = await browser.newPage({ viewport: { width: 430, height: 844 } })
    await page.goto(proxy.proxyUrl)
    const draw = () => page.evaluate<{ draw: number, index: number, count: number, label: string, x: number, y: number }>(
      'window.__uiFuzzDraw()')
    const getTrace = async () => (await fetch(proxy.controlUrl + '/export', {
      headers: { 'x-fuzz-token': proxy.controlToken },
    })).json()

    // Draw picks among button + [role="option"] + [role="checkbox"] (3 visible controls).
    const first = await draw()
    expect(first.count).toBe(3)
    // Synthetic click on another element must NOT clear pendingDraw or inflate actions.
    await page.locator('[role="option"]').evaluate(el => (el as HTMLElement).click())
    await page.mouse.click(first.x, first.y)

    // Clicking attach triggers hidden <input type="file">.click() synthetically -> only 1 trusted click recorded.
    let attachDraw = first
    while (attachDraw.label !== 'Add attachment') {
      attachDraw = await draw()
    }
    await page.evaluate(() => (window as { __uiFuzzFlush?: () => Promise<void> }).__uiFuzzFlush?.())
    const beforeTrace = await getTrace()
    const beforeMatched = beforeTrace.matchedDraws as number
    const beforeActions = beforeTrace.totalActions as number
    await page.mouse.click(attachDraw.x, attachDraw.y)
    await page.evaluate(() => (window as { __uiFuzzFlush?: () => Promise<void> }).__uiFuzzFlush?.())
    const afterAttach = await getTrace()
    expect(afterAttach.totalActions).toBe(beforeActions + 1)
    expect(afterAttach.matchedDraws).toBe(beforeMatched + 1)
    expect(afterAttach.actions.at(-1)?.draw).toBe(attachDraw.draw)

    // Verify all 3 roles (button, option, checkbox) can be sampled across draws.
    const labels = new Set<string>([first.label, attachDraw.label])
    for (let i = 0; i < 20; i += 1) {
      labels.add((await draw()).label)
    }
    expect(labels).toEqual(new Set(['Add attachment', 'Option A', 'Check B']))

    // Verify window.__uiFuzzFlush() delivers a pageerror immediately before /export (no 250ms wait).
    await page.evaluate(async () => {
      const errorEvent = new ErrorEvent('error', { message: 'flush-probe-error' })
      window.dispatchEvent(errorEvent)
      await (window as { __uiFuzzFlush?: () => Promise<void> }).__uiFuzzFlush?.()
    })
    const flushedTrace = await getTrace()
    expect(flushedTrace.hardErrors.some((e: { kind?: string, message?: string }) =>
      e.kind === 'pageerror' && e.message === 'flush-probe-error')).toBe(true)
  } finally {
    await browser.close()
    await proxy.close()
    await rm(baseDir, { recursive: true, force: true })
  }
}, 25_000)

it('reports progress metrics and target-aware nudges in /step while suppressing race nudge when raceCompleted', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'step-nudge-test-'))
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (typeof address === 'string' || !address) throw new Error('No address')
  const script = new URL('../skills/ui-stateful-fuzzer/scripts/fuzz-proxy.mjs', import.meta.url)
  const { startFuzzProxy } = await import(script.href)
  const proxy = await startFuzzProxy({
    baseDir,
    staticDir: baseDir,
    target: 'http://127.0.0.1:' + address.port,
    apiPrefixes: ['/api', '/ws'],
    rewriteHost: true,
    targetSteps: 30,
    raceCompleted: true,
  })
  const connectionPromise = once(server, 'connection')
  const client = new WebSocket(proxy.proxyUrl.replace('http:', 'ws:') + '/ws')
  try {
    await writeFile(join(baseDir, 'index.html'), '<html><body>ok</body></html>')
    const html = await (await fetch(proxy.proxyUrl)).text()
    const token = /probe\.js\?t=([a-f0-9]+)/u.exec(html)?.[1]
    if (!token) throw new Error('Missing probe token')

    const [upstream] = await connectionPromise
    const received1 = once(client, 'message')
    upstream.send(JSON.stringify({
      type: 'message.created',
      message: { id: 'm1', turnId: 't1', role: 'assistant', text: 'hello' },
    }))
    await received1
    const received2 = once(client, 'message')
    upstream.send(JSON.stringify({
      type: 'task.updated',
      task: { id: 't1', executionStatus: 'completed' },
    }))
    await received2

    const events = Array.from({ length: 15 }, (_, i) => ({
      ts: Date.now() + i,
      kind: 'action',
      action: 'click',
      viewport: { width: 1280, height: 800 },
      target: { tag: 'button', text: `Btn ${i}` },
    }))
    const postRes = await fetch(`${proxy.proxyUrl}/__fuzz/events?t=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events }),
    })
    expect(postRes.status).toBe(204)

    const stepRes = await (await fetch(proxy.controlUrl + '/step', {
      method: 'POST',
      headers: { 'x-fuzz-token': proxy.controlToken, 'content-type': 'application/json' },
      body: JSON.stringify({ settleMs: 0 }),
    })).json()

    expect(stepRes).toMatchObject({
      totalActions: 15,
      mobileActions: 0,
      assistantReplies: 1,
      completedTurns: 1,
    })
    const nudges: string[] = stepRes.coverageNudge.nudges
    expect(nudges.some(n => n.includes('No slow-motion hold/release race'))).toBe(false)
    expect(nudges.some(n => n.includes('Narrow-viewport coverage is 0/9'))).toBe(true)
    expect(nudges.some(n => n.includes('Completed assistant replies are 1/2'))).toBe(true)
  } finally {
    client.terminate()
    await proxy.close()
    server.close()
    await rm(baseDir, { recursive: true, force: true })
  }
})

it('only records post-pair race failures and hard errors, without raw error messages', async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }))
  const dir = await mkdtemp(join(tmpdir(), 'race-test-'))
  try {
    const page = await browser.newPage()
    const errors = [{ kind: 'http', status: 503, message: crypto.randomUUID() }]
    await recordRaceIssue(page, dir, 'pair', { hardErrors: errors })
    await recordRaceIssue(page, dir, 'handoff', { hardErrors: [] })
    expect(listFindings(dir)).toEqual([])
    await recordRaceIssue(page, dir, 'stop', { totalActions: 4 })
    await recordRaceIssue(page, dir, 'handoff', { hardErrors: errors })
    const entries = listFindings(dir)
    expect(entries).toHaveLength(2)
    expect(entries[0]?.screenshot).toMatch(/race[.]png$/u)
    expect(entries[0]?.actual).toContain('stop')
    expect(entries[1]?.evidence).toContain('http 503')
    expect(JSON.stringify(entries)).not.toContain(errors[0]!.message)
  } finally {
    await browser.close()
    await rm(dir, { recursive: true, force: true })
  }
}, 25_000)
