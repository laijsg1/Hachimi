import { expect } from '@playwright/test'
import { messageV2Schema, primaryBootstrapSchema, wsFrameV2Schema } from '@hachimi/protocol'
import type { MessageV2 } from '@hachimi/protocol'
import { seedHistory } from '../../../tools/hachimi-ctl/tests/support/seed-history.ts'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

const size = 100000

test('100,000 条历史只读取尾页，向上分页和返回最新均保持 DOM 有界', async ({ page, gateway }, info) => {
  await openDot(page, gateway)
  await expect.poll(async () => {
    const config = await (await gateway.request('primary/config')).json()
    return config.modelConfig?.options?.length ?? 0
  }).toBeGreaterThan(0)
  const calls: URL[] = []
  const startup: string[] = []
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (pathname.startsWith('/api/')) startup.push(request.method() + ' ' + pathname)
  })
  const session = { id: 'large-history', title: '长期对话', createdAtMs: 1, updatedAtMs: 2 }
  function rows(first: number, last: number): MessageV2[] {
    return Array.from({ length: last - first + 1 }, (_, index) => {
      const seq = first + index
      return {
        id: 'message-' + seq, seq, sessionId: session.id, turnId: null, localId: null,
        role: 'user', text: '历史消息 ' + seq, attachments: [], createdAtMs: seq + (seq >= size - 9 ? 600_001 : 0),
      }
    })
  }

  await page.route('**/api/primary/**', async (route) => {
    const url = new URL(route.request().url())
    calls.push(url)
    if (url.pathname.endsWith('/bootstrap')) {
      await route.fulfill({ json: {
        session, tailMessages: rows(size - 49, size), syncedSeq: size, oldestLoadedSeq: size - 49, pendingReceipts: [],
        activeTasks: [], activeTasksTotal: 0, pendingPermissions: [], memoryRevision: 1,
        config: { model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
      } })
    } else if (url.pathname.endsWith('/tasks') || url.pathname.endsWith('/waits')) {
      await route.continue()
    } else {
      const last = Number(url.searchParams.get('before_seq')) - 1
      await route.fulfill({ json: { messages: rows(last - 49, last) } })
    }
  })

  await page.reload()
  await waitForConnected(page)
  const items = page.getByRole('list', { name: '消息' }).getByRole('listitem')
  await expect(items).toHaveCount(50)
  await expect(items.last()).toContainText('历史消息 100000')
  await expect.poll(() => [...startup].sort()).toEqual([
    'GET /api/agy/auth/status', 'GET /api/ambient', 'GET /api/primary/bootstrap', 'GET /api/primary/tasks',
    'GET /api/primary/waits', 'GET /api/v2/capabilities', 'GET /api/v2/model-capabilities', 'GET /api/voice/config',
    'POST /api/ws-ticket',
  ])
  await expect.poll(() => calls.map(({ pathname, search }) => pathname + search).sort()).toEqual([
    '/api/primary/bootstrap?limit=50&taskLimit=20&taskThreads=1&taskThreadsV2=1&taskThreadsV3=1&taskThreadsV4=1&taskThreadsV5=1&taskThreadsV6=1&taskThreadsV7=1&taskThreadsV8=1',
    '/api/primary/tasks?view=panel&limit=20&offset=0',
    '/api/primary/waits',
  ])
  const divider = items.filter({ hasText: '历史消息 99991' }).locator('time')
  await expect(divider).toHaveAttribute('datetime', new Date(99991 + 600_001).toISOString())
  await expect(page.getByRole('list', { name: '消息' }).locator('time')).toHaveCount(2)
  const earlier = page.getByRole('button', { name: '加载更早消息' })
  await earlier.scrollIntoViewIfNeeded()
  const bottom = page.getByRole('button', { name: '滚动到底部' })
  await expect(bottom).toBeVisible()
  await bottom.click()
  await expect(bottom).toHaveCount(0)
  for (let pageIndex = 1; pageIndex <= 6; pageIndex++) {
    await earlier.click()
    await expect(items.first()).toHaveAttribute('data-message-seq', String(size - 49 - pageIndex * 50))
    await expect(items).toHaveCount(Math.min(50 + pageIndex * 50, 200))
  }
  const latest = page.getByRole('button', { name: '返回最新' })
  await expect(latest).toBeVisible()
  await expect(items.filter({ hasText: '历史消息 100000' })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('bounded-history.png') })
  await latest.click()
  await expect(items).toHaveCount(50)
  await expect(items.last()).toContainText('历史消息 100000')
  expect(calls.filter(({ pathname }) => pathname.endsWith('/messages')).map((url) => url.search)).toEqual(
    [99951, 99901, 99851, 99801, 99751, 99701, 100001].map((seq) => '?before_seq=' + seq + '&limit=50&taskThreads=1&taskThreadsV2=1&taskThreadsV3=1&taskThreadsV4=1&taskThreadsV5=1&taskThreadsV6=1&taskThreadsV7=1&taskThreadsV8=1'),
  )
})

test.describe('SQLite 历史与实时消息', () => {
  test.use({ scenario: 'browser-timeline' })

  test('从 SQLite 读尾页和历史页，历史窗口保留布局并追上 WebSocket 新消息', async ({ page, context, gateway }, info) => {
    const total = 210
    const initial = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
    seedHistory(gateway.database, initial.session.id, total)
    const socket = page.waitForEvent('websocket', (ws) => new URL(ws.url()).pathname === '/ws')
    const bootstrap = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/primary/bootstrap')
    await openDot(page, gateway)
    const items = page.getByRole('list', { name: '消息' }).getByRole('listitem')
    const sequences = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, index) => first + index)
    const domSequences = () => items.evaluateAll((rows) => rows.map((row) => Number(row.getAttribute('data-message-seq'))))
    const tail = primaryBootstrapSchema.parse(await (await bootstrap).json())
    expect(tail.tailMessages.map(({ seq }) => seq)).toEqual(sequences(161, 210))
    await expect.poll(domSequences).toEqual(sequences(161, 210))
    const earlier = page.getByRole('button', { name: '加载更早消息' })
    async function loadBefore(before: number) {
      const loaded = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === '/api/primary/messages' && url.searchParams.get('before_seq') === String(before)
          && url.searchParams.get('limit') === '50'
      })
      await earlier.click()
      const response = await loaded
      expect(response.status()).toBe(200)
      const { messages } = await response.json() as { messages: unknown }
      expect(messageV2Schema.array().parse(messages).map(({ seq }) => seq)).toEqual(sequences(Math.max(1, before - 50), before - 1))
      await expect(items.first()).toHaveAttribute('data-message-seq', String(Math.max(1, before - 50)))
    }
    for (const before of [161, 111, 61, 11]) await loadBefore(before)
    const latest = page.getByRole('button', { name: '返回最新' })
    await expect(latest).toBeVisible()
    await expect.poll(domSequences).toEqual(sequences(1, 200))
    await expect(items.first()).toContainText('SQLite 历史消息 1')
    await page.screenshot({ path: info.outputPath('sqlite-history-detached.png') })

    const ws = await socket
    const incoming = ws.waitForEvent('framereceived', { predicate: ({ payload }) => {
      const frame = wsFrameV2Schema.safeParse(JSON.parse(payload.toString()))
      return frame.success && frame.data.type === 'message.created' && frame.data.message.text === '最新回合已完成'
    } })
    const peer = await context.newPage()
    await peer.goto('/')
    await waitForConnected(peer)
    await peer.getByRole('textbox', { name: '任务' }).fill('查询历史后继续')
    await peer.getByRole('button', { name: '发送', exact: true }).click()
    await incoming
    await expect(latest).toBeVisible()
    await expect.poll(domSequences).toEqual(sequences(1, 200))
    await expect(items.filter({ hasText: '最新回合已完成' })).toHaveCount(0)

    await latest.click()
    await expect(latest).toHaveCount(0)
    await expect(items.last()).toContainText('最新回合已完成')
    await expect.poll(domSequences).toEqual(sequences(164, 213))
    await expect(items.filter({ hasText: '查询历史后继续' })).toHaveCount(1)
    await page.screenshot({ path: info.outputPath('sqlite-history-live-tail.png') })
    for (const before of [164, 114, 64, 14]) await loadBefore(before)
    await expect.poll(domSequences).toEqual(sequences(1, 200))
    await expect(items.first()).toContainText('SQLite 历史消息 1')
    await latest.click()
    await expect.poll(domSequences).toEqual(sequences(164, 213))
    await expect(items.last()).toContainText('最新回合已完成')
  })
})
