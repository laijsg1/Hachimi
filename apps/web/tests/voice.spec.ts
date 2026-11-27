import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { expectPairingOnly, openDot, pairInSettings, test, withIsolatedGateway } from './fixtures/isolated-gateway.ts'

type VoiceStub = {
  calls: string[]
  result: (text: string) => void
  error: (code: string) => void
}

async function installVoiceStub(page: Page) {
  await page.addInitScript(() => {
    const stub: VoiceStub = { calls: [], result: () => undefined, error: () => undefined }
    class Recognition {
      onresult?: (event: { resultIndex: number; results: { isFinal: boolean; 0: { transcript: string } }[] }) => void
      onerror?: (event: { error: string }) => void
      start() {
        const { onresult, onerror } = this
        stub.result = (transcript) => onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript } }] })
        stub.error = (error) => onerror?.({ error })
        stub.calls.push('start')
      }
      abort() { stub.calls.push('abort') }
    }
    Object.defineProperty(window, 'SpeechRecognition', { value: undefined })
    Object.defineProperty(window, 'webkitSpeechRecognition', { value: Recognition })
    Object.defineProperty(window, 'speechSynthesis', { value: {
      speak: () => stub.calls.push('speak'),
      cancel: () => stub.calls.push('stop-speaking'),
    } })
    Object.defineProperty(window, 'voiceStub', { value: stub })
  })
}

test('语音能力缺失时隐藏按钮，不影响草稿输入', async ({ page, gateway }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'SpeechRecognition', { value: undefined })
    Object.defineProperty(window, 'webkitSpeechRecognition', { value: undefined })
  })
  await openDot(page, gateway)
  await expect(page.getByRole('button', { name: '语音输入', exact: true })).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: '任务' })).toBeEditable()
})

test('语音只追加草稿，并在页面隐藏、发送、取消和切换网关时停止', async ({ page, gateway }, info) => {
  await installVoiceStub(page)
  const requests: string[] = []
  page.on('request', (request) => { if (request.method() === 'POST') requests.push(new URL(request.url()).pathname) })
  await openDot(page, gateway)
  const input = page.getByRole('textbox', { name: '任务' })
  const start = page.getByRole('button', { name: '语音输入', exact: true })
  const cancel = page.getByRole('button', { name: '取消语音输入' })
  const calls = () => page.evaluate(() => (Reflect.get(window, 'voiceStub') as VoiceStub).calls)
  const produce = (text: string) => page.evaluate((value) => (Reflect.get(window, 'voiceStub') as VoiceStub).result(value), text)
  await input.fill('先写草稿')
  await start.click()
  await expect(cancel).toBeVisible()
  await produce('口述内容')
  await expect(input).toHaveValue('先写草稿 口述内容')
  await page.evaluate(() => (Reflect.get(window, 'voiceStub') as VoiceStub).error('network'))
  await expect(page.getByRole('alert')).toContainText('语音识别网络不可用')
  await expect(input).toHaveValue('先写草稿 口述内容')
  await page.screenshot({ path: info.outputPath('voice-draft.png') })

  await start.click()
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    Reflect.deleteProperty(document, 'visibilityState')
  })
  await expect(start).toBeVisible()
  await produce('后台迟到')
  await expect(input).toHaveValue('先写草稿 口述内容')

  await start.click()
  await cancel.click()
  await expect(start).toBeVisible()
  await start.click()
  await page.getByRole('button', { name: '发送' }).click()
  await expect(start).toBeVisible()
  const messages = page.getByRole('list', { name: '消息' })
  await expect(messages.getByText('先写草稿 口述内容', { exact: true })).toBeVisible()
  await produce('发送后迟到')
  await expect(input).toHaveValue('')

  await start.click()
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
  await expect(start).toBeVisible()
  await start.click()
  await page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' }).click()
  const settings = page.getByRole('dialog', { name: '通用', exact: true })
  await expectPairingOnly(settings)
  await withIsolatedGateway({}, async (alternate) => {
    await settings.getByRole('button', { name: '取消配对' }).click()
    const { pairing } = await alternate.createPairing({ label: '另一个网关' })
    await pairInSettings(page, pairing)
    await expect(settings.getByText(alternate.url, { exact: true })).toBeVisible()
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(start).toBeVisible()
    const log = await calls()
    expect(log.filter((call) => call === 'abort')).toHaveLength(6)
    expect(log.filter((call) => call === 'stop-speaking').length).toBeGreaterThanOrEqual(10)
    expect(requests.sort()).toEqual([
      '/api/pairing/redeem', '/api/pairing/redeem', '/api/primary/messages', '/api/ws-ticket', '/api/ws-ticket',
    ])
  }, info)
})
