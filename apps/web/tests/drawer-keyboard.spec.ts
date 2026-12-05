import { expect, test as base } from '@playwright/test'
import type { Page } from '@playwright/test'
import { navigate, openDot, withIsolatedGateway } from './fixtures/isolated-gateway.ts'
import type { Gateway } from './fixtures/isolated-gateway.ts'

const test = base.extend<{ gateway: Gateway }>({
  gateway: async ({}, use, info) => {
    await withIsolatedGateway({
      desktopEnabled: true,
      appsProvider: {
        url: 'https://api.example.test',
        callback: 'https://api.example.test/mcp-oauth/callback',
        ambientClock: '',
      },
    }, use, info)
  },
})

test.skip(({ isMobile }) => !isMobile, '仅验证移动端 390×844 软键盘适配')
test.describe.configure({ timeout: 60_000 })

async function installFakeVisualViewport(page: Page) {
  await page.addInitScript(() => {
    const target = new EventTarget()
    const state = {
      height: window.innerHeight,
      width: window.innerWidth,
      offsetTop: 0,
      offsetLeft: 0,
      pageTop: 0,
      pageLeft: 0,
      scale: 1,
    }
    const descriptors = Object.getOwnPropertyDescriptors({
      get height() { return state.height },
      get width() { return state.width },
      get offsetTop() { return state.offsetTop },
      get offsetLeft() { return state.offsetLeft },
      get pageTop() { return state.pageTop },
      get pageLeft() { return state.pageLeft },
      get scale() { return state.scale },
      onresize: null,
      onscroll: null,
    })
    const fakeViewport = Object.defineProperties(target, descriptors)
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      get() { return fakeViewport },
    })
    ;(window as unknown as {
      __setTestVisualViewport: (next: Partial<typeof state>) => void
    }).__setTestVisualViewport = (next) => {
      const topChanged = next.offsetTop !== undefined && next.offsetTop !== state.offsetTop
      Object.assign(state, next)
      fakeViewport.dispatchEvent(new Event('resize'))
      if (topChanged) fakeViewport.dispatchEvent(new Event('scroll'))
    }
  })
}

async function setVisualViewport(page: Page, next: { height: number; offsetTop: number; scale?: number }) {
  await page.evaluate((patch) => {
    const fn = (window as unknown as { __setTestVisualViewport?: (arg: typeof patch) => void }).__setTestVisualViewport
    if (!fn) throw new Error('__setTestVisualViewport missing')
    fn(patch)
  }, next)
}

test('移动端 Vault 编辑表单在软键盘弹起与收起时保持内部滚动且外层与页面不位移', async ({ page, gateway }, info) => {
  test.skip(!info.project.use.isMobile, '仅验证移动端 390×844 软键盘适配')
  await installFakeVisualViewport(page)
  await openDot(page, gateway)
  await navigate(page, '保险库')

  const dialog = page.getByRole('dialog', { name: '保险库', exact: true })
  await expect(dialog).toBeVisible()
  await expect.poll(() => dialog.boundingBox()).toMatchObject({ x: 0, y: 0, width: 390, height: 844 })

  const login = dialog.getByRole('region', { name: '登录凭据（Agent 自动登录）', exact: true })
  await login.getByLabel('凭据标签').fill('移动端键盘测试')
  await login.getByLabel('站点地址（可选）').fill('https://example.com/login')
  await login.getByLabel('用户名').fill('mobile-user')
  await login.getByLabel('登录密码', { exact: true }).fill('mobile-secret-123')
  await login.getByLabel('TOTP 种子（可选）').fill('JBSWY3DPEHPK3PXP')
  await login.getByRole('button', { name: '保存登录凭据' }).click()

  const card = login.getByRole('region', { name: '移动端键盘测试' })
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: '编辑 / 轮换' }).click()

  const editTotp = card.getByLabel('TOTP 种子（可选）')
  const saveEdit = card.getByRole('button', { name: '保存凭据变更' })
  await expect(editTotp).toBeVisible()
  await expect(saveEdit).toBeVisible()

  await dialog.locator('.drawer-content').evaluate((content) => { content.scrollTop = 0 })
  await editTotp.evaluate((element) => { (element as HTMLElement).focus({ preventScroll: true }) })
  await setVisualViewport(page, { height: 420, offsetTop: 24 })

  await expect(dialog).toHaveAttribute('data-keyboard-open', 'true')
  await expect(dialog).toHaveCSS('padding-bottom', '0px')
  await expect.poll(() => dialog.boundingBox()).toMatchObject({ x: 0, y: 24, width: 390, height: 420 })

  await expect.poll(async () => {
    return await dialog.evaluate((dlg) => {
      const content = dlg.querySelector('.drawer-content') as HTMLElement
      const input = dlg.querySelector('[aria-label="移动端键盘测试"] input[name="totpSeed"]') as HTMLElement
      const field = input.closest('.vault-field') as HTMLElement
      const contentRect = content.getBoundingClientRect()
      const fieldRect = field.getBoundingClientRect()
      return {
        dialogScrollTop: dlg.scrollTop,
        windowScrollY: window.scrollY,
        contentScrollTop: content.scrollTop,
        fieldTopOk: fieldRect.top >= contentRect.top,
        fieldBottomOk: fieldRect.bottom <= contentRect.bottom,
      }
    })
  }).toMatchObject({
    dialogScrollTop: 0,
    windowScrollY: 0,
    fieldTopOk: true,
    fieldBottomOk: true,
  })
  expect(await dialog.locator('.drawer-content').evaluate((el) => el.scrollTop)).toBeGreaterThan(0)

  // 在 iOS WKWebView 中轻点非交互空白处不会原生触发失焦，验证 Drawer 的 click 处理器主动 blur 密码/TOTP 输入框
  await expect(editTotp).toBeFocused()
  await dialog.locator('.drawer-header h2').dispatchEvent('click')
  await expect(editTotp).not.toBeFocused()

  await saveEdit.scrollIntoViewIfNeeded()
  const saveBox = await saveEdit.boundingBox()
  expect(saveBox).not.toBeNull()
  expect(saveBox!.y).toBeGreaterThanOrEqual(24)
  expect(saveBox!.y + saveBox!.height).toBeLessThanOrEqual(444)

  await card.getByLabel('用户名').fill('mobile-user-updated')
  await saveEdit.click()
  await expect(card.getByText('mobile-user-updated · https://example.com · 已保存 TOTP 种子')).toBeVisible()

  await setVisualViewport(page, { height: 844, offsetTop: 0 })
  await expect(dialog).not.toHaveAttribute('data-keyboard-open')
  await expect.poll(() => dialog.boundingBox()).toMatchObject({ x: 0, y: 0, width: 390, height: 844 })
  expect(await page.evaluate(() => window.scrollY)).toBe(0)
})

test('云电脑 VNC 代理 textarea 获焦时不触发抽屉自动滚动', async ({ page, gateway }, info) => {
  test.skip(!info.project.use.isMobile, '仅验证移动端 390×844 软键盘适配')
  await installFakeVisualViewport(page)
  await openDot(page, gateway)

  await page.getByRole('button', { name: /^Hachimi，设置与管理/u }).click()
  await page.getByRole('dialog', { name: '通用', exact: true }).getByRole('button', { name: '打开云电脑', exact: true }).click()

  const pane = page.getByRole('dialog', { name: '云电脑' })
  await expect(pane.getByRole('button', { name: '只读查看' })).toHaveAttribute('aria-pressed', 'true')
  await pane.getByRole('button', { name: '接管操作' }).click()
  await expect(pane.getByRole('button', { name: '接管操作' })).toHaveAttribute('aria-pressed', 'true')

  const proxy = pane.getByRole('textbox', { name: '云电脑键盘' })
  await expect(proxy).toHaveAttribute('data-vnc-keyboard-proxy', 'true')
  await pane.getByRole('button', { name: '唤起键盘' }).click()
  await expect(proxy).toBeFocused()

  await setVisualViewport(page, { height: 460, offsetTop: 20 })
  await expect(pane).toHaveAttribute('data-keyboard-open', 'true')
  await expect.poll(() => pane.boundingBox()).toMatchObject({ x: 0, y: 20, width: 390, height: 460 })

  const state = await pane.evaluate((dlg) => new Promise<{
    contentScrollTop: number
    dialogScrollTop: number
    windowScrollY: number
  }>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const content = dlg.querySelector('.drawer-content') as HTMLElement
      resolve({
        contentScrollTop: content.scrollTop,
        dialogScrollTop: dlg.scrollTop,
        windowScrollY: window.scrollY,
      })
    }))
  }))
  expect(state).toEqual({
    contentScrollTop: 0,
    dialogScrollTop: 0,
    windowScrollY: 0,
  })

  // Drawer 的空白处 click 失焦处理器不应误让 VNC 代理 textarea 失焦
  await pane.locator('.drawer-header h2').dispatchEvent('click')
  await expect(proxy).toBeFocused()
})
