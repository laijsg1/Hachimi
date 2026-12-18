// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MessageV2, SupportedLocale } from '@hachimi/protocol'

const copyTextSpy = vi.fn(async (_value: string) => {})

vi.mock('../src/framework/components/clipboard.ts', () => ({
  copyText: (value: string) => copyTextSpy(value),
}))

vi.mock('../src/framework/sync/use-conversation.ts', () => ({
  useConversation: () => ({
    status: 'connected',
    connection: { serverUrl: 'http://127.0.0.1:8787', bearerToken: 'tok' },
  }),
  conversationActions: {
    openThread: vi.fn(),
  },
}))

const {
  initI18n,
  setLanguagePreference,
  translateCheckinSummary,
  translatePermissionAction,
  translatePermissionTarget,
  translateSystemNoticeText,
  translateWaitMessage,
} = await import('../src/framework/i18n/index.ts')
const { ThreadMessage } = await import('../src/product/ThreadMessage.tsx')

function makeMessage(overrides: Partial<MessageV2> = {}): MessageV2 {
  return {
    id: 'msg-1',
    sessionId: 'primary',
    seq: 1,
    turnId: 'turn-1',
    localId: null,
    role: 'system',
    kind: 'system_notice',
    text: '',
    attachments: [],
    createdAtMs: 1_000,
    ...overrides,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  copyTextSpy.mockReset()
  copyTextSpy.mockResolvedValue(undefined)
  document.body.innerHTML = ''
  setLanguagePreference('zh-CN')
})

describe('R2-1: broker approval Parameter preview localization', () => {
  it('converts unambiguous field separators and handles server priority reordering while preserving in-value Chinese semicolons', () => {
    const raw = [
      '目标服务：Gmail',
      '操作内容：发送邮件（GMAIL_SEND_EMAIL）',
      '涉及字段：to, subject, body, note',
      '参数预览：subject: Weekly Sync；to: alice@example.com；body: Line 1；keep me；note: Done',
      '确认原因：该操作将向外部服务写入或修改数据，需要你确认后再执行。',
    ].join('\n')

    expect(translatePermissionTarget(raw, 'en')).toBe([
      'Target service: Gmail',
      'Action: 发送邮件（GMAIL_SEND_EMAIL）',
      'Fields: to, subject, body, note',
      'Parameter preview: subject: Weekly Sync; to: alice@example.com; body: Line 1；keep me; note: Done',
      'Reason: This action writes or modifies data in an external service and requires your confirmation before execution.',
    ].join('\n'))

    expect(translatePermissionTarget(raw, 'zh-CN')).toBe(raw)
  })

  it('preserves ambiguous duplicate field-key delimiters verbatim', () => {
    const raw = [
      '目标服务：Gmail',
      '操作内容：发送邮件（GMAIL_SEND_EMAIL）',
      '涉及字段：subject, body',
      '参数预览：subject: A；body: B；body: C',
    ].join('\n')

    expect(translatePermissionTarget(raw, 'en')).toBe([
      'Target service: Gmail',
      'Action: 发送邮件（GMAIL_SEND_EMAIL）',
      'Fields: subject, body',
      'Parameter preview: subject: A；body: B；body: C',
    ].join('\n'))
  })

  it('translates genuine >8-field overflow suffixes (singular & plural) and preserves fake or mismatched overflow suffixes', () => {
    const nineFields = Array.from({ length: 9 }, (_, i) => `f${i + 1}`)
    const nineRaw = [
      '目标服务：Notion',
      `涉及字段：${nineFields.join(', ')}`,
      `参数预览：${nineFields.slice(0, 8).map((f, i) => `${f}: ${i + 1}`).join('；')}；…及其他 1 个字段`,
    ].join('\n')
    expect(translatePermissionTarget(nineRaw, 'en')).toContain(
      'Parameter preview: f1: 1; f2: 2; f3: 3; f4: 4; f5: 5; f6: 6; f7: 7; f8: 8; …and 1 more field',
    )

    const elevenFields = Array.from({ length: 11 }, (_, i) => `k${i + 1}`)
    const elevenRaw = [
      '目标服务：Notion',
      `涉及字段：${elevenFields.join(', ')}`,
      `参数预览：${elevenFields.slice(0, 8).map((f, i) => `${f}: ${i + 1}`).join('；')}；…及其他 3 个字段`,
    ].join('\n')
    expect(translatePermissionTarget(elevenRaw, 'en')).toContain(
      'Parameter preview: k1: 1; k2: 2; k3: 3; k4: 4; k5: 5; k6: 6; k7: 7; k8: 8; …and 3 more fields',
    )

    // <= 8 fields: fake overflow suffix must remain untouched
    const fakeFewRaw = [
      '目标服务：Gmail',
      '涉及字段：subject, body',
      '参数预览：subject: Hi；body: 文本；…及其他 1 个字段',
    ].join('\n')
    expect(translatePermissionTarget(fakeFewRaw, 'en')).toContain(
      'Parameter preview: subject: Hi; body: 文本；…及其他 1 个字段',
    )

    // > 8 fields with mismatched overflow count: must remain untouched
    const fakeCountRaw = [
      '目标服务：Notion',
      `涉及字段：${nineFields.join(', ')}`,
      `参数预览：${nineFields.slice(0, 8).map((f, i) => `${f}: ${i + 1}`).join('；')}；…及其他 2 个字段`,
    ].join('\n')
    expect(translatePermissionTarget(fakeCountRaw, 'en')).toContain(
      'Parameter preview: f1: 1; f2: 2; f3: 3; f4: 4; f5: 5; f6: 6; f7: 7; f8: 8；…及其他 2 个字段',
    )
  })

  it('translates exact redacted field/top-level values while preserving literal and nested occurrences', () => {
    const raw = [
      '目标服务：Stripe',
      '涉及字段：apiKey, note, payload, secret',
      '参数预览：apiKey: [已隐藏]；note: 原文包含 [已隐藏]；payload: {"token":"[已隐藏]"}；secret: [已隐藏]',
    ].join('\n')

    expect(translatePermissionTarget(raw, 'en')).toBe([
      'Target service: Stripe',
      'Fields: apiKey, note, payload, secret',
      'Parameter preview: apiKey: [Redacted]; note: 原文包含 [已隐藏]; payload: {"token":"[已隐藏]"}; secret: [Redacted]',
    ].join('\n'))

    const topLevelRedacted = [
      '目标服务：Stripe',
      '涉及字段：无',
      '参数预览：[已隐藏]',
    ].join('\n')
    expect(translatePermissionTarget(topLevelRedacted, 'en')).toBe([
      'Target service: Stripe',
      'Fields: None',
      'Parameter preview: [Redacted]',
    ].join('\n'))

    const noFieldsLine = [
      '目标服务：Stripe',
      '参数预览：raw：keep；value',
    ].join('\n')
    expect(translatePermissionTarget(noFieldsLine, 'en')).toBe([
      'Target service: Stripe',
      'Parameter preview: raw：keep；value',
    ].join('\n'))
  })
})

describe('R2-2 & R2-3: Ambient OAuth and routine system_notice localization', () => {
  it('translates Ambient OAuth invite notices with explicit locale independent of global store', () => {
    initI18n()
    setLanguagePreference('zh-CN')

    const gmailNotice = '已连接「Gmail」，支持后台只读感知与近 60 天历史回扫。可在下方卡片直接批准或暂不开启，不会执行任何写入操作。'
    expect(translateSystemNoticeText(gmailNotice, 'en')).toBe(
      'Gmail is connected. You can enable read-only background awareness and history backfill, or choose Not Now. No data will be modified.',
    )
    expect(translateSystemNoticeText(gmailNotice, 'zh-CN')).toBe(gmailNotice)

    const fallbackNotice = '已连接「数据源」，支持后台只读感知与近 60 天历史回扫。可在下方卡片直接批准或暂不开启，不会执行任何写入操作。'
    expect(translateSystemNoticeText(fallbackNotice, 'en')).toBe(
      'data source is connected. You can enable read-only background awareness and history backfill, or choose Not Now. No data will be modified.',
    )
    expect(translateSystemNoticeText(fallbackNotice, 'zh-CN')).toBe(fallbackNotice)
  })

  it('translates manual and scheduled routine notices while preserving arbitrary routine names', () => {
    initI18n()
    setLanguagePreference('zh-CN')

    const cases = [
      ['手动试跑例程 · 每日简报', 'Manual routine run · 每日简报'],
      ['定时触发例程 · Weekly · Ops — {{source}} $1', 'Scheduled routine run · Weekly · Ops — {{source}} $1'],
      ['手动试跑例程 · ', 'Manual routine run · '],
    ] as const

    for (const [raw, expectedEn] of cases) {
      expect(translateSystemNoticeText(raw, 'en')).toBe(expectedEn)
      expect(translateSystemNoticeText(raw, 'zh-CN')).toBe(raw)
    }

    const unmatched = '我回扫了「Gmail」，新增 2 个关注主题，更新 1 个。'
    expect(translateSystemNoticeText(unmatched, 'en')).toBe(unmatched)
  })

  it('renders localized notices in ThreadMessage, switches live without mutating message, keeps actions off, and distinguishes Copy Full vs Copy Step', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    initI18n()
    setLanguagePreference('en')

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    const ambientRaw = '已连接「Google Calendar」，支持后台只读感知与近 60 天历史回扫。可在下方卡片直接批准或暂不开启，不会执行任何写入操作。'
    const manualRaw = '手动试跑例程 · Morning Digest'
    const scheduledRaw = '定时触发例程 · 晚间汇总 · Daily'
    const unmatchedRaw = '自定义系统提示'

    const ambientMsg = makeMessage({ id: 'n-ambient', text: ambientRaw })
    const manualMsg = makeMessage({ id: 'n-manual', text: manualRaw })
    const scheduledMsg = makeMessage({ id: 'n-scheduled', text: scheduledRaw })
    const unmatchedMsg = makeMessage({ id: 'n-other', text: unmatchedRaw })
    const reminderMsg = makeMessage({ id: 'r-rem', kind: 'scheduled_reminder', text: manualRaw })
    const assistantMsg = makeMessage({ id: 'a-1', role: 'assistant', kind: undefined, text: manualRaw })
    const receiptMsg = makeMessage({ id: 'rc-1', role: 'assistant', kind: 'receipt', text: manualRaw })

    const rawStepText = '步骤详情：手动试跑例程 · Morning Digest'
    const stepNoticeMsg = makeMessage({
      id: 'n-steps',
      text: manualRaw,
      steps: [{ seq: 1, text: rawStepText }],
    })

    try {
      await act(async () => {
        root.render(createElement('div', null,
          createElement(ThreadMessage, { message: ambientMsg, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: manualMsg, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: scheduledMsg, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: unmatchedMsg, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: reminderMsg, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: assistantMsg, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: receiptMsg, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, {
            message: stepNoticeMsg,
            showSteps: true,
            version: 1,
            speaking: false,
            onReply: () => {},
          }),
        ))
      })

      const articles = container.querySelectorAll('article.thread-message:not([data-step="true"])')
      expect(articles[0]?.textContent).toContain(
        'Google Calendar is connected. You can enable read-only background awareness and history backfill, or choose Not Now. No data will be modified.',
      )
      expect(articles[0]?.querySelector('.message-actions')).toBeNull()
      expect(articles[1]?.textContent).toContain('Manual routine run · Morning Digest')
      expect(articles[1]?.querySelector('.message-actions')).toBeNull()
      expect(articles[2]?.textContent).toContain('Scheduled routine run · 晚间汇总 · Daily')
      expect(articles[3]?.textContent).toContain(unmatchedRaw)
      // Non-system_notice kinds must NOT be rewritten
      expect(articles[4]?.textContent).toContain(manualRaw)
      expect(articles[5]?.textContent).toContain(manualRaw)
      expect(articles[6]?.textContent).toContain(manualRaw)

      // Underlying message objects remain unmutated
      expect(ambientMsg.text).toBe(ambientRaw)
      expect(manualMsg.text).toBe(manualRaw)

      // Step context menu on system_notice with steps: Copy Step -> verbatim rawStepText; Copy Full -> localized displayText
      const stepBubble = container.querySelector('.task-step-item .thread-bubble') as HTMLElement | null
      expect(stepBubble).not.toBeNull()

      await act(async () => {
        stepBubble?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
      })
      const copyStepBtn = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes('Copy Step')) as HTMLElement | undefined
      expect(copyStepBtn).toBeDefined()
      await act(async () => { copyStepBtn?.click() })
      expect(copyTextSpy).toHaveBeenLastCalledWith(rawStepText)

      await act(async () => {
        stepBubble?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
      })
      const copyFullBtn = [...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes('Copy Full Message')) as HTMLElement | undefined
      expect(copyFullBtn).toBeDefined()
      await act(async () => { copyFullBtn?.click() })
      expect(copyTextSpy).toHaveBeenLastCalledWith('Manual routine run · Morning Digest')

      // Live locale switch back to zh-CN updates rendered notices immediately
      await act(async () => { setLanguagePreference('zh-CN') })
      expect(articles[0]?.textContent).toContain(ambientRaw)
      expect(articles[1]?.textContent).toContain(manualRaw)
      expect(articles[2]?.textContent).toContain(scheduledRaw)

      // Multi-device per-locale independence
      const locales: SupportedLocale[] = ['zh-CN', 'en']
      expect(locales.map((loc) => translateSystemNoticeText(manualRaw, loc))).toEqual([
        manualRaw,
        'Manual routine run · Morning Digest',
      ])
    } finally {
      await act(async () => { root.unmount() })
    }
  })
})

describe('R2-4: worker-lifecycle & compaction system_notice localization', () => {
  it('translates all canonical standalone notices and task-status reasons with 850 tokens & 12k tokens variants', () => {
    initI18n()
    setLanguagePreference('zh-CN')

    const standaloneCases = [
      ['记忆已遗忘，已中断本轮', 'Memory forgotten; this turn was interrupted.'],
      ['已自动压缩上下文', 'Context compacted automatically.'],
      ['已自动压缩上下文（当前约 850 tokens）', 'Context compacted automatically (currently ~850 tokens).'],
      ['已自动压缩上下文（当前约 12k tokens）', 'Context compacted automatically (currently ~12k tokens).'],
    ] as const
    for (const [raw, expectedEn] of standaloneCases) {
      expect(translateSystemNoticeText(raw, 'en')).toBe(expectedEn)
      expect(translateSystemNoticeText(raw, 'zh-CN')).toBe(raw)
    }

    const reasonCases = [
      ['后台任务：已改向', 'Background task: Steered'],
      ['后台任务：已停止', 'Background task: Stopped'],
      ['请求：任务未能完成', 'Request: Task did not complete'],
      ['新任务：后台任务或审批超时', 'New task: Timed out waiting for task or approval'],
      ['后台任务：后台审批超时', 'Background task: Approval timed out'],
      ['后台任务：执行已中断，无法确认上一轮是否完成', 'Background task: Interrupted; unable to confirm whether the previous turn completed'],
      ['后台任务：上下文压缩未能完成', 'Background task: Context compaction did not complete'],
      ['后台任务：已完成上下文压缩', 'Background task: Context compacted'],
      ['后台任务：已完成上下文压缩（当前约 850 tokens）', 'Background task: Context compacted (currently ~850 tokens)'],
      ['后台任务：已完成上下文压缩（当前约 12k tokens）', 'Background task: Context compacted (currently ~12k tokens)'],
      ['后台任务：已完成上下文压缩，后续对话将基于精简上下文继续', 'Background task: Context compacted; future turns will continue from the compacted context'],
      ['后台任务：当前会话缓存已重置，下次对话将自动以精简上下文启动', 'Background task: Session cache reset; the next turn will start with compacted context'],
      ['后台任务：已复用刚完成的自动上下文压缩', 'Background task: Reused recent automatic context compaction'],
      ['后台任务：Worker 执行器隔离能力尚未启用', 'Background task: Worker isolation is not enabled'],
      ['请求：Router 暂不可用，请重试。', 'Request: Router is temporarily unavailable. Please retry.'],
      ['请求：协调超时，请重试。', 'Request: Coordination timed out. Please retry.'],
      ['请求：协调未能完成，请重试。', 'Request: Coordination did not complete. Please retry.'],
    ] as const
    for (const [raw, expectedEn] of reasonCases) {
      expect(translateSystemNoticeText(raw, 'en')).toBe(expectedEn)
      expect(translateSystemNoticeText(raw, 'zh-CN')).toBe(raw)
    }
  })

  it('protects routine names ending in status phrases, handles embedded colons, and preserves unknown, multiline, and prototype-key notices verbatim', () => {
    initI18n()
    setLanguagePreference('zh-CN')

    // Precedence: Routine prefix MUST match before generic `：已停止` / `：已改向` suffix
    expect(translateSystemNoticeText('手动试跑例程 · 巡检：已停止', 'en')).toBe('Manual routine run · 巡检：已停止')
    expect(translateSystemNoticeText('定时触发例程 · 巡检：已改向', 'en')).toBe('Scheduled routine run · 巡检：已改向')

    // Custom title with embedded fullwidth colon
    expect(translateSystemNoticeText('日报：TLS 巡检：已停止', 'en')).toBe('日报：TLS 巡检: Stopped')

    // Multiline held-steer addenda, unknown reasons, dynamic uncertainty warnings, empty title, and Object.prototype keys stay verbatim
    const passthrough = [
      '后台任务：已停止\n仍有待处理追问',
      '后台任务：未知状态原因',
      '后台任务：可能已部分写入外部服务，请核实',
      '：已停止',
      '后台任务：toString',
      '后台任务：constructor',
      '协调未能完成，请重试或使用停止按钮',
      '请求：协调未能完成，请重试或使用停止按钮',
    ]
    for (const raw of passthrough) {
      expect(translateSystemNoticeText(raw, 'en')).toBe(raw)
    }
  })

  it('keeps assistant/user/untyped-system/threadCheckin untouched and preserves attachments, steps, and action restrictions on translated notices', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    initI18n()
    setLanguagePreference('en')

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    const steeredNotice = makeMessage({
      id: 'n-steered',
      text: '后台任务：已改向',
      attachments: [{ id: 'att-1', name: 'partial-report.md', mediaType: 'text/markdown', url: '/api/reports/partial-report.md' }],
      steps: [{ seq: 1, text: '步骤 1：收集日志' }],
    })
    const stoppedNotice = makeMessage({ id: 'n-stopped', text: '后台任务：已停止' })
    const assistantClarification = makeMessage({
      id: 'a-clarify',
      role: 'assistant',
      kind: undefined,
      text: '协调未能完成，请重试或使用停止按钮',
    })
    const userMsg = makeMessage({ id: 'u-1', role: 'user', kind: undefined, text: '后台任务：已停止' })
    const untypedSystem = makeMessage({ id: 's-untyped', role: 'system', kind: undefined, text: '后台任务：已停止' })
    const checkinNotice = makeMessage({
      id: 'n-checkin',
      role: 'system',
      kind: 'system_notice',
      turnId: null,
      text: '后台任务：已停止',
      threadCheckin: {
        threadSessionId: 'thread-1',
        threadTitle: 'Release Audit',
        category: 'blocker',
        summary: '需要操作确认：执行命令',
        repoName: null,
        branchLabel: null,
        resolvedAtMs: null,
        resolvedReason: null,
      },
    })

    try {
      await act(async () => {
        root.render(createElement('div', null,
          createElement(ThreadMessage, { message: steeredNotice, showSteps: true, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: stoppedNotice, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: assistantClarification, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: userMsg, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: untypedSystem, version: 1, speaking: false, onReply: () => {} }),
          createElement(ThreadMessage, { message: checkinNotice, version: 1, speaking: false, onReply: () => {} }),
        ))
      })

      const nonStepArticles = container.querySelectorAll('article.thread-message:not([data-step="true"])')
      // 0: steeredNotice (translated + keeps attachment + keeps step + no .message-actions)
      expect(nonStepArticles[0]?.textContent).toContain('Background task: Steered')
      expect(nonStepArticles[0]?.querySelector('.thread-files')?.textContent).toContain('partial-report.md')
      expect(nonStepArticles[0]?.querySelector('.message-actions')).toBeNull()
      expect(container.querySelector('.task-step-item')?.textContent).toContain('步骤 1：收集日志')
      // 1: stoppedNotice
      expect(nonStepArticles[1]?.textContent).toContain('Background task: Stopped')
      expect(nonStepArticles[1]?.querySelector('.message-actions')).toBeNull()
      // 2: assistant clarification reply untouched
      expect(nonStepArticles[2]?.textContent).toContain('协调未能完成，请重试或使用停止按钮')
      // 3: user message untouched
      expect(nonStepArticles[3]?.textContent).toContain('后台任务：已停止')
      // 4: untyped system message untouched
      expect(nonStepArticles[4]?.textContent).toContain('后台任务：已停止')
      // 5: threadCheckin rendered via dedicated TaskThreadCheckinCard early return (not generic notice paragraph)
      expect(container.textContent).toContain('Release Audit')
      expect(container.textContent).toContain('Approval needed: Run command')
    } finally {
      await act(async () => { root.unmount() })
    }
  })
})

describe('PR #4 wait_for & CommandWaitBar EN localization', () => {
  it('localizes wait_for permission action, checkin summary, default wait message, and interrupted-wait system notices while keeping zh-CN verbatim', () => {
    initI18n()
    setLanguagePreference('zh-CN')

    expect(translatePermissionAction('执行等待命令', 'en')).toBe('Run wait command')
    expect(translatePermissionAction('执行等待命令', 'zh-CN')).toBe('执行等待命令')

    expect(translateCheckinSummary('需要操作确认：执行等待命令', 'en')).toBe('Approval needed: Run wait command')
    expect(translateCheckinSummary('需要操作确认：执行等待命令', 'zh-CN')).toBe('需要操作确认：执行等待命令')

    expect(translateWaitMessage('等待任务状态变化', 'en')).toBe('Waiting for task status change')
    expect(translateWaitMessage('等待任务状态变化', 'zh-CN')).toBe('等待任务状态变化')
    expect(translateWaitMessage('Waiting for deployment job #42', 'en')).toBe('Waiting for deployment job #42')

    const suffix = '。等待进程已中断，执行结果未知。请先核实实际状态，原命令未自动重跑。'
    const defaultNotice = '等待任务状态变化' + suffix
    expect(translateSystemNoticeText(defaultNotice, 'en')).toBe(
      'Waiting for task status change. The waiting process was interrupted and the outcome is unknown. Verify the actual state first; the original command was not automatically re-run.',
    )
    expect(translateSystemNoticeText(defaultNotice, 'zh-CN')).toBe(defaultNotice)

    const customWithPeriod = 'Waiting for CI build.' + suffix
    expect(translateSystemNoticeText(customWithPeriod, 'en')).toBe(
      'Waiting for CI build. The waiting process was interrupted and the outcome is unknown. Verify the actual state first; the original command was not automatically re-run.',
    )

    const customWithColonAndFullstop = '构建：生产包。' + suffix
    expect(translateSystemNoticeText(customWithColonAndFullstop, 'en')).toBe(
      '构建：生产包. The waiting process was interrupted and the outcome is unknown. Verify the actual state first; the original command was not automatically re-run.',
    )
    expect(translateSystemNoticeText(customWithColonAndFullstop, 'zh-CN')).toBe(customWithColonAndFullstop)

    // Preserve terminal ?, !, ..., and … without adding a duplicate period
    expect(translateSystemNoticeText('Ready?' + suffix, 'en')).toBe(
      'Ready? The waiting process was interrupted and the outcome is unknown. Verify the actual state first; the original command was not automatically re-run.',
    )
    expect(translateSystemNoticeText('Done!' + suffix, 'en')).toBe(
      'Done! The waiting process was interrupted and the outcome is unknown. Verify the actual state first; the original command was not automatically re-run.',
    )
    expect(translateSystemNoticeText('Waiting...' + suffix, 'en')).toBe(
      'Waiting... The waiting process was interrupted and the outcome is unknown. Verify the actual state first; the original command was not automatically re-run.',
    )
    expect(translateSystemNoticeText('Waiting…' + suffix, 'en')).toBe(
      'Waiting… The waiting process was interrupted and the outcome is unknown. Verify the actual state first; the original command was not automatically re-run.',
    )

    // Bare suffix without wait message prefix stays untouched
    expect(translateSystemNoticeText(suffix, 'en')).toBe(suffix)
  })
})
