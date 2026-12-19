import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { openDot, test } from './fixtures/isolated-gateway.ts'

const pane = (page: Page) => page.getByRole('region', { name: '子会话', exact: true })
const draftBox = (scope: Page | Locator) => scope.getByRole('textbox', { name: '任务', exact: true })
const textStep = (text: string) => ({
  type: 'update',
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
})

test.describe('子会话「事项」Tab 全链路验收', () => {
  test.use({ scenario: 'dynamic' })

  test('双 Tab 实时打点、筛选、双向未读、草稿与 ChoiceCard 保活、引用纠偏及 /compact 不丢失', async ({ page, gateway }) => {
    await gateway.writeScenario({
      steps: [textStep('默认回复')],
      variants: [
        {
          contains: '排查发布慢并记录节点',
          steps: [
            {
              type: 'record_thread_item',
              lazy: true,
              item: { kind: 'progress', title: '完成构建耗时采样', detail: '定位到 TypeScript 重复编译占用 65% 时间。' },
            },
            {
              type: 'record_thread_item',
              item: { kind: 'decision', title: '改用增量编译缓存', detail: '选了增量缓存提速 3 倍，放弃全量重建。' },
            },
            {
              type: 'record_thread_item',
              item: { kind: 'blocker', title: '等待 CI 缓存目录权限', detail: '需要运维开放 /var/cache/tsbuild 写入权限。' },
            },
            {
              type: 'record_thread_item',
              item: { kind: 'progress', title: '本地基准测试已通过' },
            },
            {
              type: 'show_card',
              card: {
                title: '确认下一步优化项',
                choice: {
                  mode: 'multi',
                  options: [
                    { id: 'cache', label: '先上线增量缓存', recommended: true },
                    { id: 'parallel', label: '先拆并行任务' },
                  ],
                },
              },
            },
            textStep('已梳理出 4 个关键节点，请查看确认。'),
          ],
        },
        {
          contains: '把缓存目录改到项目内',
          steps: [
            {
              type: 'assert_blocks',
              image: 0,
              embeddedText: 0,
              wireIncludes: ['改用增量编译缓存', '把缓存目录改到项目内'],
            },
            { type: 'gate', name: 'steer-reply' },
            textStep('收到纠偏，已将缓存目录调整到项目内。'),
          ],
        },
      ],
    })

    await openDot(page, gateway)

    // Create a new subsession via API and open it in UI
    const createRes = await gateway.request('task-threads?taskThreadsV8=1', {
      method: 'POST',
      body: { localId: 'items-e2e-1', text: '排查发布慢并记录节点', title: '发布提速排查' },
    })
    expect(createRes.status).toBe(200)

    const threadCard = page.getByRole('button', { name: /打开子会话 发布提速排查/u })
    await expect(threadCard).toBeVisible()
    await threadCard.click()

    const threadPane = pane(page)
    await expect(threadPane).toBeVisible()
    await expect(threadPane.getByText('已梳理出 4 个关键节点，请查看确认。')).toBeVisible()

    // Tabs are visible; Items tab shows count 4 + unread dot
    const chatTab = threadPane.getByRole('tab', { name: /^聊天/u })
    const itemsTab = threadPane.getByRole('tab', { name: /^事项/u })
    await expect(chatTab).toHaveAttribute('aria-selected', 'true')
    await expect(itemsTab).toContainText('4')
    await expect(itemsTab.getByRole('img', { name: '有新的关键事项' })).toBeVisible()

    // Draft text + unsubmitted ChoiceCard selection in Chat tab must survive tab switching
    const optionCheckbox = threadPane.getByRole('checkbox', { name: /先拆并行任务/u })
    await optionCheckbox.click()
    await expect(optionCheckbox).toBeChecked()
    await draftBox(threadPane).fill('保留中的草稿内容')

    // Switch to Items tab -> unread dot clears, draft preserved
    await itemsTab.click()
    await expect(itemsTab).toHaveAttribute('aria-selected', 'true')
    await expect(itemsTab.getByRole('img', { name: '有新的关键事项' })).toHaveCount(0)
    await expect(draftBox(threadPane)).toHaveValue('保留中的草稿内容')

    // All 4 items render chronologically with 3-way filter pills (>= 4 items)
    const itemRows = threadPane.locator('.task-item-row')
    await expect(itemRows).toHaveCount(4)
    await expect(threadPane.locator('.task-item-card[data-item-kind="decision"]')).toContainText('改用增量编译缓存')
    await expect(threadPane.locator('.task-item-card[data-item-kind="blocker"]')).toContainText('等待 CI 缓存目录权限')

    // Filter by 决策 & 阻塞 & back to 全部
    await threadPane.getByRole('button', { name: /^决策/u }).click()
    await expect(itemRows).toHaveCount(1)
    await expect(itemRows.first()).toContainText('改用增量编译缓存')

    await threadPane.getByRole('button', { name: /^阻塞/u }).click()
    await expect(itemRows).toHaveCount(1)
    await expect(itemRows.first()).toContainText('等待 CI 缓存目录权限')

    await threadPane.getByRole('button', { name: /^全部/u }).click()
    await expect(itemRows).toHaveCount(4)

    // Structured "引用纠偏" on decision item #2
    await threadPane.getByRole('button', { name: '引用事项 #2 进行纠偏' }).click()
    const composerQuote = threadPane.locator('.composer-item-quote')
    await expect(composerQuote).toBeVisible()
    await expect(composerQuote).toContainText('决策')
    await expect(composerQuote).toContainText('#2')
    await expect(composerQuote).toContainText('改用增量编译缓存')

    await draftBox(threadPane).fill('把缓存目录改到项目内')
    await threadPane.getByRole('button', { name: '发送', exact: true }).click()

    // Stay on Items tab after sending; wait for AI reply while staying on Items tab
    await expect(itemsTab).toHaveAttribute('aria-selected', 'true')
    await expect(composerQuote).toHaveCount(0)

    await gateway.waitForGate('steer-reply')
    await gateway.release('steer-reply')

    // Unread dot appears on Chat tab when AI finishes replying while user is on Items tab
    await expect(chatTab.getByRole('img', { name: '有新的聊天回复' })).toBeVisible()

    // Switch back to Chat tab: unread dot clears, ChoiceCard draft is preserved, and quoted item chip renders
    await chatTab.click()
    await expect(chatTab.getByRole('img', { name: '有新的聊天回复' })).toHaveCount(0)
    await expect(optionCheckbox).toBeChecked()
    await expect(threadPane.locator('.thread-item-quote')).toContainText('改用增量编译缓存')
    await expect(threadPane.getByText('收到纠偏，已将缓存目录调整到项目内。')).toBeVisible()

    // /compact does NOT erase recorded items
    await draftBox(threadPane).fill('/compact')
    await threadPane.getByRole('button', { name: '发送', exact: true }).click()
    await expect(threadPane.getByText(/已完成上下文压缩|当前会话缓存已重置/u)).toBeVisible()

    await itemsTab.click()
    await expect(itemRows).toHaveCount(4)
  })

  test('移动端 390×844 下在「事项」Tab 审批卡始终可达、零横向溢出且支持英文 i18n', async ({ page, gateway }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await gateway.writeScenario({
      steps: [textStep('默认')],
      variants: [
        {
          contains: '需要审批的长任务',
          steps: [
            {
              type: 'record_thread_item',
              item: { kind: 'progress', title: '准备执行变更前检查', detail: '即将申请一次外部操作确认。' },
            },
            {
              type: 'permission',
              toolCall: { toolCallId: 'perm-sync-1', title: '推送变更到远端仓库', kind: 'execute' },
            },
            {
              type: 'record_thread_item',
              item: { kind: 'progress', title: '审批通过并完成同步' },
            },
            textStep('同步已完成。'),
          ],
        },
      ],
    })

    await openDot(page, gateway)
    const createRes = await gateway.request('task-threads?taskThreadsV8=1', {
      method: 'POST',
      body: { localId: 'items-mobile-1', text: '需要审批的长任务', title: '移动端审批与事项' },
    })
    expect(createRes.status).toBe(200)

    await page.getByRole('button', { name: /打开子会话 移动端审批与事项/u }).click()
    const threadPane = pane(page)
    await expect(threadPane).toBeVisible()

    // Wait for permission card to appear, then switch to Items tab
    const allowButton = threadPane.getByRole('button', { name: '允许执行', exact: true })
    await expect(allowButton).toBeVisible()

    const itemsTab = threadPane.getByRole('tab', { name: /^事项/u })
    await itemsTab.click()
    await expect(itemsTab).toHaveAttribute('aria-selected', 'true')
    await expect(threadPane.locator('.task-item-row')).toHaveCount(1)

    // Permission card stays visible & reachable in shared bottom dock while on Items tab!
    await expect(allowButton).toBeVisible()

    // Zero horizontal overflow at 390×844
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    expect(overflow).toBe(false)

    // Approve directly from Items tab -> item #2 arrives live on Items tab
    await allowButton.click()
    await expect(threadPane.locator('.task-item-row')).toHaveCount(2)
    await expect(threadPane.locator('.task-item-row').last()).toContainText('审批通过并完成同步')

    // Switch language to English and verify EN labels
    await page.evaluate(() => {
      localStorage.setItem('hachimi.language', 'en')
    })
    await page.reload()
    await page.getByRole('button', { name: /Open thread 移动端审批与事项/u }).click()
    const enPane = page.getByRole('region', { name: 'Thread', exact: true })
    await expect(enPane.getByRole('tab', { name: /^Chat/u })).toBeVisible()
    const enItemsTab = enPane.getByRole('tab', { name: /^Items/u })
    await expect(enItemsTab).toContainText('2')
    await enItemsTab.click()
    await expect(enPane.getByRole('button', { name: 'Quote item #1 to steer' })).toBeVisible()
  })
})
