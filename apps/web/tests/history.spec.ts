import { expect } from '@playwright/test'
import type { MessageV2 } from '@hachimi/protocol'
import { openDot, test } from './fixtures/isolated-gateway.ts'

const size = 100000

test('100,000 条历史只读取尾页，向上分页和返回最新均保持 DOM 有界', async ({ page, gateway }, info) => {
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
        session, tailMessages: rows(size - 49, size), syncedSeq: size, oldestLoadedSeq: size - 49,
        activeTasks: [], activeTasksTotal: 0, pendingPermissions: [], memoryRevision: 1,
        config: { model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null, providerVersion: null },
      } })
    } else {
      const last = Number(url.searchParams.get('before_seq')) - 1
      await route.fulfill({ json: { messages: rows(last - 49, last) } })
    }
  })

  await openDot(page, gateway.url)
  const items = page.getByRole('list', { name: '消息' }).getByRole('listitem')
  await expect(items).toHaveCount(50)
  await expect(items.last()).toContainText('历史消息 100000')
  expect(calls.map(({ pathname, search }) => pathname + search)).toEqual(['/api/primary/bootstrap?limit=50&taskLimit=20'])
  await expect.poll(() => [...startup].sort()).toEqual([
    'GET /api/agy/auth/status', 'GET /api/primary/bootstrap', 'GET /api/v2/capabilities', 'POST /api/ws-ticket',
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
  expect(calls.slice(1).map((url) => url.search)).toEqual(
    [99951, 99901, 99851, 99801, 99751, 99701, 100001].map((seq) => '?before_seq=' + seq + '&limit=50'),
  )
})
