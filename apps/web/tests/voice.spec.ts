import { expect } from '@playwright/test'
import { voiceConfigResponseSchema } from '@hachimi/protocol'
import {
  expectPairingOnly, openDot, pairInSettings, test, withIsolatedGateway,
} from './fixtures/isolated-gateway.ts'
import {
  getFakeAudioStats, installFakeAudioCapture, startLoopbackSttBroker,
} from './fixtures/voice.ts'

test('未配置 Broker 且未填 Key 时，语音按钮自动隐藏，不影响草稿输入', async ({ page, gateway }) => {
  await installFakeAudioCapture(page)
  await openDot(page, gateway)

  const cfgRes = await gateway.request('voice/config')
  expect(cfgRes.status).toBe(200)
  expect(voiceConfigResponseSchema.parse(await cfgRes.json()).effective).toEqual({
    mode: 'unavailable',
    source: 'none',
    provider: 'none',
  })

  await expect(page.getByRole('button', { name: '语音输入', exact: true })).toHaveCount(0)
  const input = page.getByRole('textbox', { name: '任务' })
  await expect(input).toBeEditable()
  await input.fill('无语音通道也可以输入')
  await expect(input).toHaveValue('无语音通道也可以输入')
})

test('AI 流式语音识别：CAS 锚定、手改重锚定、停止/取消与生命周期释放', async ({ page }, info) => {
  const broker = await startLoopbackSttBroker({ registrationToken: 'e2e-stt-reg-token' })
  try {
    await withIsolatedGateway({
      sttBrokerUrl: broker.url,
      sttBrokerRegistrationToken: 'e2e-stt-reg-token',
    }, async (gateway) => {
      await installFakeAudioCapture(page)
      const postPaths: string[] = []
      page.on('request', (request) => {
        if (request.method() === 'POST') postPaths.push(new URL(request.url()).pathname)
      })

      await openDot(page, gateway)
      const input = page.getByRole('textbox', { name: '任务' })
      const start = page.getByRole('button', { name: '语音输入', exact: true })
      const stop = page.getByRole('button', { name: '停止语音输入', exact: true })

      await expect(start).toBeVisible()
      await input.fill('先写草稿')

      // Session 1: streaming interim -> final -> late interim drop -> manual edit re-anchor -> stop finalizing
      const waitSession1 = broker.nextSession()
      await start.click()
      const session1 = await waitSession1

      await expect(page.getByRole('status')).toContainText('正在实时识别（托管服务）')
      await expect(stop).toBeVisible()
      await expect(page.getByRole('button', { name: '取消语音输入', exact: true })).toHaveCount(0)
      await expect.poll(() => session1.audioBytes).toBeGreaterThan(0)

      session1.sendInterim('seg-1', '流式')
      await expect(input).toHaveValue('先写草稿 流式')

      session1.sendFinal('seg-1', '第一段')
      await expect(input).toHaveValue('先写草稿 第一段')

      // Late interim for finalized segment must be dropped
      session1.sendInterim('seg-1', '旧预览回退')
      await expect(input).toHaveValue('先写草稿 第一段')

      // User manually edits draft during recording
      await input.fill('先写草稿 第一段（手改）')
      session1.sendInterim('seg-2', '不应覆写手改')
      await expect(input).toHaveValue('先写草稿 第一段（手改）')

      session1.sendFinal('seg-2', '第二段')
      await expect(input).toHaveValue('先写草稿 第一段（手改） 第二段')

      // Stop button enters finalizing and waits for final + done
      await stop.click()
      await expect(page.getByRole('status')).toContainText('正在完成转写')
      await expect.poll(() => session1.clientFrames).toContainEqual({ type: 'stop' })

      session1.sendFinal('seg-3', '收尾')
      session1.sendDone()
      await expect(start).toBeVisible()
      await expect(input).toHaveValue('先写草稿 第一段（手改） 第二段 收尾')
      await page.screenshot({ path: info.outputPath('voice-draft.png') })

      // Session 2: upstream network error freezes draft and alerts
      const waitSession2 = broker.nextSession()
      await start.click()
      const session2 = await waitSession2
      await expect(page.getByRole('status')).toContainText('正在实时识别（托管服务）')
      session2.sendError('network')
      await expect(page.getByRole('alert')).toContainText('语音识别网络不可用')
      await expect(start).toBeVisible()
      await expect(input).toHaveValue('先写草稿 第一段（手改） 第二段 收尾')

      // Session 3: visibilitychange hidden cancels immediately and drops late frames
      const waitSession3 = broker.nextSession()
      await start.click()
      const session3 = await waitSession3
      await expect(stop).toBeVisible()
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        Reflect.deleteProperty(document, 'visibilityState')
      })
      await expect(start).toBeVisible()
      session3.sendFinal('seg-late', '后台迟到')
      await expect(input).toHaveValue('先写草稿 第一段（手改） 第二段 收尾')

      // Session 4: stopping preserves already-emitted text and waits for final overwrite + done
      const waitSession4 = broker.nextSession()
      await start.click()
      const session4 = await waitSession4
      await expect(stop).toBeVisible()
      session4.sendInterim('seg-4', '临时')
      await expect(input).toHaveValue('先写草稿 第一段（手改） 第二段 收尾 临时')
      await stop.click()
      await expect(stop).toBeDisabled()
      await expect.poll(() => session4.clientFrames).toContainEqual({ type: 'stop' })
      session4.sendFinal('seg-4', '临时定稿')
      session4.sendDone()
      await expect(start).toBeVisible()
      await expect(input).toHaveValue('先写草稿 第一段（手改） 第二段 收尾 临时定稿')

      // Session 5: Send cancels voice, sends current draft, and drops late frames
      const waitSession5 = broker.nextSession()
      await start.click()
      const session5 = await waitSession5
      await expect(stop).toBeVisible()
      await page.getByRole('button', { name: '发送' }).click()
      await expect(start).toBeVisible()
      const messages = page.getByRole('list', { name: '消息' })
      await expect(messages.getByText('先写草稿 第一段（手改） 第二段 收尾 临时定稿', { exact: true })).toBeVisible()
      session5.sendFinal('seg-5', '发送后迟到')
      await expect(input).toHaveValue('')

      // Session 6: pagehide releases capture
      const waitSession6 = broker.nextSession()
      await start.click()
      await waitSession6
      await expect(stop).toBeVisible()
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
      await expect(start).toBeVisible()

      // Session 7: gateway switch in Settings releases capture
      const waitSession7 = broker.nextSession()
      await start.click()
      await waitSession7
      await expect(stop).toBeVisible()
      await page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' }).click()
      const settings = page.getByRole('dialog', { name: '通用', exact: true })
      await expectPairingOnly(settings)

      await withIsolatedGateway({ sttBrokerUrl: broker.url }, async (alternate) => {
        await settings.getByRole('button', { name: '取消配对' }).click()
        await settings.getByRole('button', { name: '确认取消配对' }).click()
        const { pairing } = await alternate.createPairing({ label: '另一个网关' })
        await pairInSettings(page, pairing)
        await expect(settings.getByText(alternate.url, { exact: true })).toBeVisible()
        await settings.getByRole('button', { name: '关闭', exact: true }).click()
        await expect(start).toBeVisible()

        const stats = await getFakeAudioStats(page)
        expect(stats.tracksStopped).toBeGreaterThanOrEqual(7)
        expect(stats.audioContextsClosed).toBeGreaterThanOrEqual(7)
        expect(stats.lastWorkletUrl).toBeTruthy()
        expect(postPaths.filter((p) => p === '/api/ws-ticket').length).toBeGreaterThanOrEqual(7)
      }, info)
    }, info)
  } finally {
    await broker.close()
  }
})

test('通用 → 语音识别：填写自定义 OpenAI Key（尾号展示、刷新持久化、实时切换按钮可见性、移除恢复）', async ({ page }, info) => {
  await withIsolatedGateway({ vaultEnabled: true }, async (gateway) => {
    await installFakeAudioCapture(page)
    await openDot(page, gateway)

    const voiceBtn = page.getByRole('button', { name: '语音输入', exact: true })
    await expect(voiceBtn).toHaveCount(0)

    await page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' }).click()
    const settings = page.getByRole('dialog', { name: '通用', exact: true })
    const voiceSection = settings.getByRole('region', { name: '语音识别' })
    await expect(voiceSection).toContainText('当前生效')
    await expect(voiceSection).toContainText('未配置')

    const keyInput = voiceSection.getByLabel('OpenAI API Key', { exact: true })
    await keyInput.fill('test-openai-key-1234')
    await voiceSection.getByRole('button', { name: '保存' }).first().click()

    await expect(voiceSection).toContainText('已配置 (••••1234)')
    await expect(voiceSection).toContainText('自定义 OpenAI（尾号 1234）')
    await expect(keyInput).toHaveValue('')
    await expect(voiceSection).not.toContainText('test-openai-key-1234')

    // Closing settings immediately shows the voice button on main conversation
    await settings.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(voiceBtn).toBeVisible()

    // Reload preserves masked key status and effective source
    await page.reload()
    await expect(voiceBtn).toBeVisible()
    await page.getByRole('button', { name: 'Hachimi，设置与管理，已连接' }).click()
    const reloadedSection = page.getByRole('dialog', { name: '通用', exact: true }).getByRole('region', { name: '语音识别' })
    await expect(reloadedSection).toContainText('已配置 (••••1234)')
    await expect(reloadedSection).toContainText('自定义 OpenAI（尾号 1234）')

    // Remove key restores unavailable state and hides main voice button
    await reloadedSection.getByRole('button', { name: '移除 OpenAI API Key', exact: true }).click()
    await expect(reloadedSection).toContainText('未配置')
    await expect(reloadedSection).not.toContainText('1234')
    await page.getByRole('dialog', { name: '通用', exact: true }).getByRole('button', { name: '关闭', exact: true }).click()
    await expect(voiceBtn).toHaveCount(0)
  }, info)
})
