import { expect } from '@playwright/test'
import type { Locator, WebSocketRoute } from '@playwright/test'
import { navigate, openDot, test, waitForConnected } from './fixtures/isolated-gateway.ts'

async function expectSprite(icon: Locator, width: number, height: number) {
  await expect(icon).toHaveCSS('shape-rendering', 'crispedges')
  await expect(icon).toHaveAttribute('aria-hidden', 'true')
  await expect(icon).toHaveCSS('width', width + 'px')
  await expect(icon).toHaveCSS('height', height + 'px')
  await expect.poll(() => icon.locator('use').first().evaluate((use: SVGUseElement) => use.getBBox().width)).toBeGreaterThan(0)
}

async function expectPaint(icon: Locator, tokens: string[]) {
  const png = await icon.screenshot({ scale: 'css' })
  const missing = await icon.evaluate(async (element, { image, tokens }) => {
    const img = new Image()
    img.src = 'data:image/png;base64,' + image
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const { data } = ctx.getImageData(0, 0, img.width, img.height)
    const colors = new Set<string>()
    for (let i = 0; i < data.length; i += 4) {
      colors.add('#' + Array.from(data.slice(i, i + 3), (v) => v.toString(16).padStart(2, '0')).join(''))
    }
    const style = getComputedStyle(element)
    return tokens.filter((token) => !colors.has(style.getPropertyValue('--pixel-' + token).trim().toLowerCase()))
  }, { image: png.toString('base64'), tokens })
  expect(missing).toEqual([])
}

test('品牌、欢迎插画和巡检按主题绘制，减弱动态效果保留首帧', async ({ page, gateway }, info) => {
  let socket: WebSocketRoute | undefined
  await page.routeWebSocket('**/ws?*', (ws) => {
    socket = ws
    ws.connectToServer()
  })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
  await openDot(page, gateway)
  const hero = page.locator('.welcome-hero')
  const moon = page.locator('.header-identity [data-pixel="moon"]')
  const strip = moon.locator('g')
  await expect(hero).toBeVisible()
  await expect(hero).toHaveAttribute('aria-hidden', 'true')
  await expect(hero).toHaveAttribute('src', '/pixels/welcome-hero.webp')
  await expect(hero).toHaveCSS('width', '125px')
  await expect(hero).toHaveCSS('height', '125px')
  await expect.poll(() => hero.evaluate((img: HTMLImageElement) =>
    img.complete && img.naturalWidth === 250 && img.naturalHeight === 250 && img.currentSrc.endsWith('/pixels/welcome-hero.webp'))).toBe(true)
  await expectSprite(moon, 24, 24)
  await expect(strip).toHaveCSS('animation-timing-function', 'steps(6)')
  const favicon = page.locator('link[rel="icon"]')
  await expect(favicon).toHaveAttribute('href', '/favicon.svg')
  expect((await page.request.get('/favicon.svg')).ok()).toBe(true)
  await expect(moon.locator('use').first()).toHaveAttribute('href', '/favicon.svg#moon')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(strip).toHaveCSS('animation-name', 'none')
  await expect(strip).toHaveCSS('transform', 'none')
  await expect.poll(() => hero.evaluate((img: HTMLImageElement) =>
    img.complete && img.naturalWidth === 250 && img.naturalHeight === 250 && img.currentSrc.endsWith('/pixels/welcome-hero-static.webp'))).toBe(true)
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme })
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
    await expectPaint(moon, ['ink', 'fur', 'shade', 'accent', 'edge'])
    expect(await page.locator('main').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
    await page.screenshot({ path: info.outputPath((info.project.use.isMobile ? 'iphone' : 'desktop') + '-welcome-' + theme + '.png') })
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await navigate(page, '自动化')
  const sleep = page.locator('[data-pixel="sleep"]')
  await expectSprite(sleep, 56, 46)
  await expect(sleep.locator('g')).toHaveCSS('animation-name', 'none')
  if (!info.project.use.isMobile) await page.screenshot({ path: info.outputPath('desktop-modal-automation.png') })
  await page.getByRole('button', { name: '关闭', exact: true }).click()
  await page.route('**/api/ws-ticket', (route) => route.abort())
  socket!.close({ code: 1012 })
  await expectSprite(page.locator('[data-pixel="sync"]'), 16, 16)
  await page.unroute('**/api/ws-ticket')
  await waitForConnected(page)
  await expect(page.locator('[data-pixel="sync"]')).toHaveCount(0)
})

test.describe('像素任务状态', () => {
  test.use({ scenario: 'pixel-workbench', workerSlots: 2 })

  test('两个运行任务共用工作猫，排队显示点环，回复保持分组', async ({ page, gateway }, info) => {
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
    await openDot(page, gateway)
    const bar = page.getByRole('button', { name: /^后台进行中/u })
    const thread = page.getByRole('list', { name: '消息' })
    for (const prompt of ['帮我安排周末的散步路线', '找一家沿途的书店', '把路线整理成清单', '看看附近的咖啡馆']) {
      await page.getByRole('textbox', { name: '任务' }).fill(prompt)
      await page.getByRole('button', { name: '发送' }).click()
      await expect(thread.getByText(prompt, { exact: true })).toBeVisible()
    }
    await expect(bar.locator('.task-count')).toHaveText('4')
    await bar.click()
    const drawer = page.getByRole('dialog', { name: '任务与子会话' })
    await expectSprite(drawer.locator('[data-pixel="loading"]').first(), 16, 16)
    await drawer.getByRole('button', { name: '关闭' }).click()
    await gateway.release('walk')
    await expect(thread.getByText(/下午三点从河边出发/)).toBeVisible()
    await gateway.release('books')
    const bookReply = thread.getByRole('listitem').filter({ hasText: '桥边有一家书店' })
    await expect(bookReply).toHaveAttribute('data-grouped', 'true')
    await expect(bookReply.getByLabel('引用的消息')).toContainText('找一家沿途的书店')
    await expect(bar.locator('.task-count')).toHaveText('2')
    await expect(bar.locator('[data-pixel="loading"]')).toHaveCount(0)
    const working = bar.locator('[data-pixel="working"]')
    await expectSprite(working, 26, 23)
    const animation = working.locator('g')
    await expect(animation).toHaveCSS('animation-name', 'pixel-frames')
    await animation.evaluate((g) => {
      const motion = g.getAnimations()[0]!
      motion.pause()
      motion.currentTime = 750
    })
    await expect(animation).toHaveCSS('transform', 'matrix(1, 0, 0, 1, -52, 0)')
    await expectPaint(working, ['ink', 'accent', 'shade', 'fur'])
    if (!info.project.use.isMobile) await page.screenshot({ path: info.outputPath('desktop-chat-active-light.png') })
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(animation).toHaveCSS('transform', 'none')
    await expectPaint(working, ['ink', 'edge', 'fur'])
    if (!info.project.use.isMobile) await page.screenshot({ path: info.outputPath('desktop-chat-dark.png') })
  })
})
