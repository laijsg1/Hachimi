import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Locator, Page } from '@playwright/test'
import type { WsFrameV2 } from '@hachimi/protocol'
import { isBlockingHardError } from '../skills/ui-stateful-fuzzer/scripts/sampling.ts'
import { addFinding } from './fuzz-report-bug.ts'
import { rewritePairingBundleOrigin } from './live-ui-fuzz.ts'

type ProxyServer = { controlUrl: string, controlToken: string, proxyPort: number, proxyUrl: string, close(): Promise<void> }

async function control(proxy: ProxyServer, path: string, body?: object) {
  const response = await fetch(proxy.controlUrl + path, {
    method: body ? 'POST' : 'GET', headers: { 'x-fuzz-token': proxy.controlToken },
    body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
  })
  if (!response.ok) throw new Error('Race proxy control failed')
  return response.json()
}

async function until<T>(read: () => T | undefined) {
  const deadline = Date.now() + 90_000
  do {
    const value = read()
    if (value) return value
    await delay(25)
  } while (Date.now() < deadline)
  throw new Error('Missing race event')
}

function button(scope: Locator | Page, name: string) {
  return scope.getByRole('button', { name, exact: true })
}

async function send(page: Page, scope: Locator, text: string, path: string) {
  const input = scope.getByRole('textbox', { name: '任务', exact: true })
  await input.fill(text)
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === path),
    button(scope, '发送').click(),
  ])
  if (response.status() !== 200 || response.request().postDataJSON().text !== text) throw new Error('Send rejected')
  return response.json()
}

async function exercise(page: Page, proxy: ProxyServer, pairing: string, stage: (name: string) => void) {
  const streams = new Map<string, string>()
  const replies = new Map<string, string>()
  const cancelled = new Set<string>()
  const completed = new Set<string>()
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    if (typeof payload !== 'string' || !payload.startsWith('{')) return
    const frame = JSON.parse(payload) as WsFrameV2
    if (frame.type === 'turn.stream' && frame.text) streams.set(frame.turnId, frame.sessionId)
    if (frame.type === 'task.updated' && frame.task.executionStatus === 'cancelled') cancelled.add(frame.task.id)
    if (frame.type === 'task.updated' && frame.task.executionStatus === 'completed') completed.add(frame.task.id)
    if (frame.type === 'message.created' && frame.message.role === 'assistant' && frame.message.turnId &&
        frame.message.kind !== 'receipt') replies.set(frame.message.turnId, frame.message.id)
  }))
  stage('pair')
  await page.goto(proxy.proxyUrl)
  await button(page, '同意并继续').click()
  await button(page, '配对连接').click()
  const settings = page.getByRole('dialog', { name: '通用', exact: true })
  const fallback = settings.getByRole('button', { name: '使用配对码' })
  if (await fallback.isVisible()) await fallback.click()
  await settings.getByRole('textbox', { name: '配对码', exact: true }).fill(pairing)
  await button(settings, '确认配对').click()
  await button(page, 'Hachimi，设置与管理，已连接').waitFor()
  await button(settings, '关闭').click()

  stage('seed')
  const main = page.getByRole('main')
  const seed = await send(page, main, '请只回复数字：三加五等于几？', '/api/primary/messages')
  const reply = await until(() => replies.get(seed.turn.id))
  const source = main.locator('[data-message-id="' + reply + '"]')
  await source.locator('.thread-bubble').focus()
  await button(source, '转入子会话').click()
  const pane = page.getByRole('region', { name: '子会话', exact: true })
  await pane.waitFor()
  stage('stream')
  const { armed } = await control(proxy, '/hold', { stream: 'ws', match: '"type":"turn[.]stream"', when: 'after' })
  let outcome
  try {
    const { taskThread, turn } = await send(page, pane,
      '请直接列出 150 个不同的中文成语，每行写序号、成语和一句释义。不要调用工具。', '/api/task-threads')
    const session = taskThread.sessionId
    if (!turn?.id || turn.source !== 'worker' || turn.sessionId !== session) throw new Error('Missing worker turn')
    const path = '/api/task-threads/' + session
    await until(() => streams.get(turn.id) === session)
    const { activeHolds } = await control(proxy, '/status')
    const hold = activeHolds.find((item: {id: string}) => item.id === armed.id)
    if (hold?.status !== 'held') throw new Error('Stream was not held')
    stage('stop')
    const [stop] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' &&
        new URL(r.url()).pathname === path + '/turns/' + turn.id + '/cancel'),
      button(pane.locator('form.dot-composer'), '停止').click(),
    ])
    const stoppedAt = Date.now()
    if (stop.status() !== 202) throw new Error('Stop rejected')
    stage('follow-up')
    let followUpAt = 0
    page.on('request', request => {
      if (!followUpAt && request.method() === 'POST' && new URL(request.url()).pathname === path + '/messages') {
        followUpAt = Date.now()
      }
    })
    const next = await send(page, pane, '请停止列举，只回复两个字：收到', path + '/messages')
    const acceptedAt = Date.now()
    if (!next.turn?.id || next.turn.id === turn.id || next.turn.sessionId !== session ||
        next.turn.userMessageId !== next.message.id) throw new Error('Missing new turn')
    stage('release')
    const { released } = await control(proxy, '/release', { stream: 'ws' })
    outcome = released[0]
    if (outcome?.id !== armed.id || !outcome.valid || outcome.releasedBy !== 'manual' || !outcome.bufferedCount) {
      throw new Error('Invalid release')
    }
    stage('reconcile')
    const answer = await until(() => cancelled.has(turn.id) && completed.has(next.turn.id) && replies.get(next.turn.id))
    await pane.locator('[data-message-id="' + answer + '"]').waitFor()
    await button(pane, '返回主对话').click()
    return {
      heldAt: hold.heldAtMs, stoppedAt, followUpAt, acceptedAt, releasedAt: outcome.endedAtMs,
      bufferedCount: outcome.bufferedCount, releasedBy: outcome.releasedBy, reconciledAt: Date.now(),
    }
  } finally {
    if (!outcome) await control(proxy, '/release', { stream: 'ws' })
  }
}

// Use the matching headless shell installed by setup:browsers in the staged checkout.
async function withRacePage<T>(work: (page: Page) => Promise<T>) {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } })
    return await work(page)
  } finally {
    await browser.close()
  }
}

export async function preflightRaceBrowser() {
  await withRacePage(async page => {
    await page.goto('data:text/html;charset=utf-8,<button>测试</button>')
    await button(page, '测试').click()
  })
}

// Never capture setup or pairing. Playwright exceptions and raw WS data may contain credentials.
export async function recordRaceIssue(page: Page, runDir: string, stage: string, trace: {
  hardErrors?: { kind?: string, status?: number }[], totalActions?: number,
}) {
  if (!['seed', 'stream', 'stop', 'follow-up', 'release', 'reconcile', 'handoff'].includes(stage)) return
  const errors = trace.hardErrors ?? []
  if (stage === 'handoff' && !errors.length) return
  const path = join(runDir, 'race.png')
  const screenshot = await page.screenshot({
    path, timeout: 5000, mask: [page.getByRole('dialog'), page.getByRole('textbox')],
  }).then(() => path, () => undefined)
  const details = errors.map(e => `${e.kind ?? 'unknown'} ${e.status ?? ''}`.trim()).join(', ')
  const blockingCount = errors.filter(e => isBlockingHardError(e)).length
  const advisoryCount = errors.length - blockingCount
  addFinding({
    runDir, screenshot, status: 'suspected', surface: 'Desktop 1280×800 / zh-CN / GCE',
    title: stage === 'handoff' ? '并发测试期间代理记录到错误' : '并发测试未完成，需核对页面和测试环境',
    steps: '1. 配对后提问三加五，等到回复并转入子会话。\n2. 请求列出 150 个成语及释义，在首个 turn.stream 后暂停下行。\n3. 点击停止，收到 202 后立即追问“请停止列举，只回复两个字：收到”。\n4. 收到 200 后手动释放，观察旧任务和新回复。',
    expected: '旧任务取消，追问在同一子会话完成并显示新回复，期间无浏览器或服务端错误。',
    actual: `阶段 ${stage}。代理错误数 ${errors.length}（阻断 ${blockingCount}，提示 ${advisoryCount}）。`,
    evidence: `已记录操作 ${trace.totalActions ?? 0}。错误类型及状态码 ${details || '无'}。`,
  })
}

// Use a separate proxy so setup and the directed race cannot inflate random walk coverage.
export async function runLiveRace(options: {
  targetUrl: string, pairingCode: string, distDir: string, storageState: string, runDir: string, port?: number,
}) {
  const script = new URL('../skills/ui-stateful-fuzzer/scripts/fuzz-proxy.mjs', import.meta.url)
  const { startFuzzProxy } = await import(script.href)
  const proxy: ProxyServer = await startFuzzProxy({
    port: options.port, staticDir: options.distDir, target: options.targetUrl, rewriteHost: true,
    apiPrefixes: ['/api', '/health', '/ws', '/mcp-oauth/callback'], wsMitmPaths: ['/ws'],
    passHeartbeats: ['"type":"ping"', '"type":"pong"'],
  })
  let stage = 'launch'
  try {
    return await withRacePage(async page => {
      stage = 'pairing-origin'
      const pairing = rewritePairingBundleOrigin(options.pairingCode, proxy.proxyUrl)
      let recorded = false
      try {
        const rawEvidence = await exercise(page, proxy, pairing, name => { stage = name })
        if (!verifyRace(rawEvidence)) throw new Error('Invalid race timing')
        stage = 'handoff'
        const state = await page.context().storageState({ indexedDB: true })
        writeFileSync(options.storageState, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
        await page.evaluate(() => (window as { __uiFuzzFlush?: () => Promise<void> }).__uiFuzzFlush?.()).catch(() => undefined)
        const trace = await control(proxy, '/export')
        const hardErrors = Array.isArray(trace.hardErrors) ? trace.hardErrors : []
        const blockingHardErrors = hardErrors.filter((error: { kind?: string } | null | undefined) => isBlockingHardError(error)).length
        recorded = true
        await recordRaceIssue(page, options.runDir, stage, trace)
        const evidence = { ...rawEvidence, blockingHardErrors }
        return { port: proxy.proxyPort, evidence }
      } finally {
        if (!recorded) {
          await page.evaluate(() => (window as { __uiFuzzFlush?: () => Promise<void> }).__uiFuzzFlush?.()).catch(() => undefined)
          const trace = await control(proxy, '/export').catch(() => ({}))
          await recordRaceIssue(page, options.runDir, stage, trace)
        }
      }
    })
  } catch (cause) {
    throw new Error('Live race failed at ' + stage, { cause })
  } finally {
    await proxy.close()
  }
}

// Only service latency after submission is excluded from the immediate follow-up budget.
export function verifyRace(raw: Record<string, unknown> | null) {
  if (!raw || raw.releasedBy !== 'manual') return null
  const { heldAt, stoppedAt, followUpAt, acceptedAt, releasedAt, reconciledAt, bufferedCount } = raw
  const times = [heldAt, stoppedAt, followUpAt, acceptedAt, releasedAt, reconciledAt]
  if (!times.every((t): t is number => typeof t === 'number' && Number.isSafeInteger(t) && t > 0)) return null
  if (times.some((t, i) => i > 0 && t < times[i - 1]!)) return null
  if (typeof bufferedCount !== 'number' || !Number.isSafeInteger(bufferedCount) || bufferedCount < 1) return null
  if (raw.blockingHardErrors !== undefined &&
      (typeof raw.blockingHardErrors !== 'number' || !Number.isSafeInteger(raw.blockingHardErrors) || raw.blockingHardErrors < 0)) {
    return null
  }
  const blockingHardErrors = raw.blockingHardErrors === undefined ? 0 : raw.blockingHardErrors
  const followUpDelayMs = times[2]! - times[1]!
  if (followUpDelayMs > 3000) return null
  return {
    heldAt, stoppedAt, followUpAt, acceptedAt, releasedAt, reconciledAt,
    bufferedCount, blockingHardErrors, releasedBy: 'manual', followUpDelayMs,
  }
}
