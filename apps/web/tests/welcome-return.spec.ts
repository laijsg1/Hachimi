import { expect } from '@playwright/test'
import { primaryBootstrapSchema } from '@hachimi/protocol'
import { seedHistory } from '../../../tools/hachimi-ctl/tests/support/seed-history.ts'
import { openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

test('超过 30 分钟重新打开落到底部欢迎画布，上滚或点提示展开历史，发送后收起续接', async ({ page, gateway }, info) => {
  const initial = primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json())
  seedHistory(gateway.database, initial.session.id, 24)
  await page.emulateMedia({ colorScheme: 'light' })
  await openDot(page, gateway)

  const stage = page.getByRole('region', { name: '欢迎回来' })
  const cue = stage.getByRole('button', { name: '历史对话' })
  const items = page.getByRole('list', { name: '消息' }).getByRole('listitem')
  await expect(stage).toBeVisible()
  await expect(stage.getByRole('heading', { name: '今天想做什么？' })).toBeVisible()
  await expect(stage.locator('.welcome-hero')).toBeVisible()
  await expect(cue).toHaveAttribute('data-visible', 'true')
  await expect(items).toHaveCount(24)

  await expect.poll(async () => {
    const scrollBox = await page.locator('.dot-scroll').boundingBox()
    const stageBox = await stage.boundingBox()
    const lastMessageBox = await items.last().boundingBox()
    if (!scrollBox || !stageBox || !lastMessageBox) return null
    return {
      coversViewport: Math.abs(stageBox.y - scrollBox.y) <= 2 && stageBox.height >= scrollBox.height - 2,
      previousHiddenAbove: lastMessageBox.y + lastMessageBox.height <= scrollBox.y + 2,
    }
  }).toEqual({ coversViewport: true, previousHiddenAbove: true })
  await page.screenshot({ path: info.outputPath('welcome-return-stage.png') })

  await cue.click()
  await expect.poll(async () => {
    const scrollBox = await page.locator('.dot-scroll').boundingBox()
    const lastMessageBox = await items.last().boundingBox()
    if (!scrollBox || !lastMessageBox) return false
    return lastMessageBox.y >= scrollBox.y && lastMessageBox.y + lastMessageBox.height <= scrollBox.y + scrollBox.height + 2
  }).toBe(true)
  await expect(stage).toHaveCount(0)
  const scroll = page.locator('.dot-scroll')
  await scroll.evaluate((host) => { host.scrollTop = 0 })
  const bottom = page.getByRole('button', { name: '滚动到底部' })
  await expect(bottom).toBeVisible()
  await page.screenshot({ path: info.outputPath('welcome-return-history-revealed.png') })
  await bottom.click()
  await expect(bottom).toHaveCount(0)
  await expect(stage).toHaveCount(0)
  await expect(items.last()).toBeInViewport()

  const composer = page.getByRole('textbox', { name: '任务' })
  await composer.fill('开启今天的新任务')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(stage).toHaveCount(0)
  await expect(items.filter({ hasText: '开启今天的新任务' })).toHaveCount(1)
  await expect(items.filter({ hasText: 'SQLite 历史消息 24' })).toHaveCount(1)

  await page.reload()
  await waitForConnected(page)
  await expect(page.getByRole('region', { name: '欢迎回来' })).toHaveCount(0)
  await expect(items.filter({ hasText: '开启今天的新任务' })).toHaveCount(1)
})

test('切回前台超过 30 分钟触发软欢迎态，存在未发草稿时不打断', async ({ page, gateway }) => {
  await page.addInitScript(() => {
    let offset = 0
    let visibility: DocumentVisibilityState = 'visible'
    const realNow = Date.now.bind(Date)
    Date.now = () => realNow() + offset
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    const host = window as Window & {
      __advanceNow?: (ms: number) => void
      __setVisibility?: (state: DocumentVisibilityState) => void
    }
    host.__advanceNow = (ms: number) => { offset += ms }
    host.__setVisibility = (state: DocumentVisibilityState) => {
      visibility = state
      document.dispatchEvent(new Event('visibilitychange'))
    }
  })

  await openDot(page, gateway)
  const composer = page.getByRole('textbox', { name: '任务' })
  await composer.fill('先聊一条普通消息')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.getByRole('list', { name: '消息' }).getByText('先聊一条普通消息', { exact: true })).toBeVisible()
  await expect.poll(async () => primaryBootstrapSchema.parse(await (await gateway.request('primary/bootstrap')).json()).activeTasksTotal).toBe(0)
  await expect(page.getByRole('button', { name: /^后台进行中/u })).toHaveCount(0)
  await expect(page.getByRole('region', { name: '欢迎回来' })).toHaveCount(0)

  await composer.fill('未发送草稿')
  await page.evaluate(() => {
    const host = window as Window & {
      __advanceNow?: (ms: number) => void
      __setVisibility?: (state: DocumentVisibilityState) => void
    }
    host.__setVisibility?.('hidden')
    host.__advanceNow?.(35 * 60_000)
    host.__setVisibility?.('visible')
  })
  await expect(page.getByRole('region', { name: '欢迎回来' })).toHaveCount(0)
  await expect(composer).toHaveValue('未发送草稿')

  await composer.fill('')
  await page.evaluate(() => {
    const host = window as Window & {
      __advanceNow?: (ms: number) => void
      __setVisibility?: (state: DocumentVisibilityState) => void
    }
    host.__setVisibility?.('hidden')
    host.__advanceNow?.(35 * 60_000)
    host.__setVisibility?.('visible')
  })
  const stage = page.getByRole('region', { name: '欢迎回来' })
  await expect(stage).toBeVisible()
  await expect(stage.getByRole('button', { name: '历史对话' })).toHaveAttribute('data-visible', 'true')
})

test('启动延迟期间展示猫看落叶开屏，连接后无缝进入且断线不再闪回开屏', async ({ page, gateway }) => {
  await openDot(page, gateway)

  const gate = Promise.withResolvers<void>()
  await page.route('**/api/primary/bootstrap?*', async (route) => {
    await gate.promise
    await route.continue()
  }, { times: 1 })

  await page.reload()
  const splash = page.locator('.boot-splash')
  await expect(splash).toBeVisible()
  await expect(splash.locator('.welcome-hero')).toHaveAttribute('src', '/pixels/welcome-hero.webp')
  await expect(splash.getByRole('status')).toHaveText('加载中…')
  await expect(page.locator('.dot-header')).toHaveCount(0)
  await expect(page.getByText('重连中')).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: '任务' })).toHaveCount(0)

  gate.resolve()
  await waitForConnected(page)
  await expect(splash).toHaveCount(0)

  const composer = page.getByRole('textbox', { name: '任务' })
  await composer.fill('断线保留的草稿')
  await gateway.restart()
  await expect(splash).toHaveCount(0)
  await expect(composer).toHaveValue('断线保留的草稿')
  await waitForConnected(page)
})
