import {
  agentEmbedLinkTitle,
  attachmentSchema,
  attachmentV2Schema,
  cardActionSchema,
  cardChoiceSchema,
  cardFieldSchema,
  cardRespondRequestSchema,
  cardRespondResponseSchema,
  cardSourceSchema,
  extractAgentEmbeds,
  extractEmbedTitle,
  isAgentEmbedLink,
  isHtmlMediaType,
  messageCardInputSchema,
  messageCardSchema,
  messageCardStateSchema,
  messageCardsUpdatedFrameSchema,
  messageSchema,
  messageV2Schema,
  primaryBootstrapSchema,
  projectFrameV1,
  projectMessageV1,
  projectMessageV2Legacy,
  projectMessageV2V3,
  projectMessageV2V4,
  projectMessageV2V5,
  projectMessageV2V6,
  projectTaskThreadMessage,
  projectTaskThreadMessageV1,
  replaceStreamingAgentEmbeds,
  replyPreview,
  wsFrameV2Schema,
} from '../src/index.ts'

describe('rich reply card schemas', () => {
  const validChoiceCard = {
    id: 'card-1',
    source: {
      kind: 'thread' as const,
      sessionId: 'thread-1',
      title: '修复部署脚本',
      repoName: 'Hachimi',
      branchLabel: 'feat/rich-reply',
    },
    title: '选择发布方案',
    body: '请确认下一步发布策略。',
    fields: [{ label: '环境', value: 'Staging' }],
    choice: {
      mode: 'single' as const,
      options: [
        { id: 'opt-a', label: '灰度 10%', description: '先观察 15 分钟', recommended: true },
        { id: 'opt-b', label: '全量发布' },
      ],
      allowOther: true,
      submitLabel: '确认',
    },
    actions: [
      { id: 'act-thread', kind: 'open_thread' as const, label: '查看子会话', threadSessionId: 'thread-1', variant: 'secondary' as const },
      { id: 'act-doc', kind: 'open_url' as const, label: '查看文档', url: 'https://example.com/release?v=1' },
      { id: 'act-reply', kind: 'reply' as const, label: '先等等', text: '暂缓发布，明天再看', variant: 'ghost' as const },
    ],
  }

  it('validates card sources, choices, actions, fields, states and responses', () => {
    expect(cardSourceSchema.parse(validChoiceCard.source)).toEqual(validChoiceCard.source)
    expect(cardFieldSchema.parse({ label: '阶段', value: '验收' })).toEqual({ label: '阶段', value: '验收' })
    expect(messageCardSchema.parse(validChoiceCard)).toEqual(validChoiceCard)

    const { id: _id, ...inputCard } = validChoiceCard
    expect(messageCardInputSchema.parse(inputCard)).toEqual(inputCard)

    const state = {
      cardId: 'card-1',
      status: 'open' as const,
      revision: 1,
      response: null,
      responseMessageId: null,
      updatedAtMs: 1_700_000_000_000,
    }
    expect(messageCardStateSchema.parse(state)).toEqual(state)

    const respondReq = {
      messageId: 'msg-1',
      cardId: 'card-1',
      clientRequestId: 'req-1',
      expectedRevision: 1,
      optionIds: ['opt-a'],
    }
    expect(cardRespondRequestSchema.parse(respondReq)).toEqual(respondReq)
    expect(cardRespondRequestSchema.parse({
      messageId: 'msg-1',
      cardId: 'card-1',
      clientRequestId: 'req-2',
      expectedRevision: 1,
      actionId: 'act-reply',
    })).toMatchObject({ actionId: 'act-reply' })
    expect(cardRespondRequestSchema.parse({
      messageId: 'msg-1',
      cardId: 'card-1',
      clientRequestId: 'req-3',
      expectedRevision: 1,
      otherText: '等压测完成再发',
    })).toMatchObject({ otherText: '等压测完成再发' })

    const respondRes = {
      cardState: {
        ...state,
        status: 'submitted' as const,
        revision: 2,
        response: { optionIds: ['opt-a'], summary: '灰度 10%' },
        responseMessageId: 'msg-2',
      },
      targetSessionId: 'thread-1',
      message: null,
      turn: null,
      replayed: false,
    }
    expect(cardRespondResponseSchema.parse(respondRes)).toEqual(respondRes)

    const frame = {
      version: 2 as const,
      kind: 'persistent' as const,
      type: 'message.cards_updated' as const,
      sessionId: 'primary-1',
      messageId: 'msg-1',
      cardStates: [respondRes.cardState],
    }
    expect(messageCardsUpdatedFrameSchema.parse(frame)).toEqual(frame)
    expect(wsFrameV2Schema.parse(frame)).toEqual(frame)
  })

  it('rejects unknown actions, duplicate option/action IDs, non-http URLs, and invalid cards/responses', () => {
    // Unknown / disallowed permission action kinds
    for (const badAction of [
      { id: 'a1', kind: 'approve_permission', label: '允许', permissionId: 'p1' },
      { id: 'a2', kind: 'allow_once', label: '允许一次' },
      { id: 'a3', kind: 'exec', label: '执行', command: 'rm -rf /' },
    ]) {
      expect(cardActionSchema.safeParse(badAction).success).toBe(false)
    }

    // Non-http(s) URLs rejected
    for (const badUrl of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/file',
      'not a url',
      'http://',
    ]) {
      expect(cardActionSchema.safeParse({
        id: 'u1', kind: 'open_url', label: '打开', url: badUrl,
      }).success).toBe(false)
    }
    expect(cardActionSchema.safeParse({
      id: 'u-ok', kind: 'open_url', label: '打开', url: 'http://localhost:3000/status',
    }).success).toBe(true)

    // Duplicate option IDs & out-of-range option count
    expect(cardChoiceSchema.safeParse({
      mode: 'single',
      options: [{ id: 'dup', label: 'A' }, { id: 'dup', label: 'B' }],
    }).success).toBe(false)
    expect(cardChoiceSchema.safeParse({
      mode: 'single',
      options: [{ id: 'only', label: 'A' }],
    }).success).toBe(false)

    // Empty card & duplicate action IDs
    expect(messageCardSchema.safeParse({ id: 'empty' }).success).toBe(false)
    expect(messageCardSchema.safeParse({ id: 'blank', body: '   ' }).success).toBe(false)
    expect(messageCardSchema.safeParse({
      id: 'dup-act',
      title: 'Test',
      actions: [
        { id: 'same', kind: 'reply', label: 'A', text: 'a' },
        { id: 'same', kind: 'reply', label: 'B', text: 'b' },
      ],
    }).success).toBe(false)

    // Invalid respond requests
    expect(cardRespondRequestSchema.safeParse({
      messageId: 'm1', cardId: 'c1', clientRequestId: 'r1', expectedRevision: 1,
    }).success).toBe(false)
    expect(cardRespondRequestSchema.safeParse({
      messageId: 'm1', cardId: 'c1', clientRequestId: 'r1', expectedRevision: 1, optionIds: [],
    }).success).toBe(false)
    expect(cardRespondRequestSchema.safeParse({
      messageId: 'm1', cardId: 'c1', clientRequestId: 'r1', expectedRevision: 1, optionIds: ['a', 'a'],
    }).success).toBe(false)
    expect(cardRespondRequestSchema.safeParse({
      messageId: 'm1', cardId: 'c1', clientRequestId: 'r1', expectedRevision: 1, actionId: 'act1', optionIds: ['a'],
    }).success).toBe(false)
  })
})

describe('level 0..7 and v1 rich reply projections', () => {
  const richAttachment = {
    id: 'att-img-1',
    name: 'chart.png',
    mediaType: 'image/png',
    url: '/api/attachments/att-img-1',
    width: 1200,
    height: 800,
  }
  const plainAttachment = {
    id: 'att-html-1',
    name: 'budget.html',
    mediaType: 'text/html; charset=utf-8',
    url: '/api/attachments/att-html-1',
  }
  const richCard = {
    id: 'card-1',
    title: '确认策略',
    choice: {
      mode: 'single' as const,
      options: [{ id: 'a', label: '方案 A' }, { id: 'b', label: '方案 B' }],
    },
  }
  const richCardState = {
    cardId: 'card-1',
    status: 'open' as const,
    revision: 1,
    response: null,
    responseMessageId: null,
    updatedAtMs: 500,
  }
  const richMessage = {
    id: 'msg-rich',
    sessionId: 'primary-1',
    turnId: null,
    seq: 20,
    localId: null,
    role: 'assistant' as const,
    text: '图表如下 ![外链](https://evil.example/leak.png) <img src="https://evil.example/p.gif"> [预算](/api/attachments/att-html-1 "agent-embed")',
    attachments: [richAttachment, plainAttachment],
    createdAtMs: 500,
    cards: [richCard],
    cardStates: [richCardState],
  }

  it('keeps v1 attachmentSchema strict while supporting optional width/height on attachmentV2Schema', () => {
    expect(attachmentV2Schema.parse(richAttachment)).toEqual(richAttachment)
    expect(attachmentV2Schema.parse({ ...plainAttachment, width: null, height: null })).toEqual({ ...plainAttachment, width: null, height: null })
    expect(attachmentSchema.safeParse(richAttachment).success).toBe(false)
    expect(messageV2Schema.parse(richMessage)).toEqual(richMessage)

    // Rejects mismatched cardStates or duplicate card IDs
    expect(messageV2Schema.safeParse({
      ...richMessage,
      cardStates: [{ ...richCardState, cardId: 'unknown-card' }],
    }).success).toBe(false)
    expect(messageV2Schema.safeParse({
      ...richMessage,
      cards: [richCard, richCard],
    }).success).toBe(false)
  })

  it('accepts taskThreadsLevel 0..8 and strips rich fields for level <= 6 and v1', () => {
    const levelSchema = primaryBootstrapSchema.pick({ taskThreadsLevel: true })
    for (let level = 0; level <= 8; level++) {
      expect(levelSchema.parse({ taskThreadsLevel: level }).taskThreadsLevel).toBe(level)
    }
    expect(levelSchema.safeParse({ taskThreadsLevel: 9 }).success).toBe(false)

    const projections = [
      projectMessageV2V6,
      projectMessageV2V5,
      projectMessageV2V4,
      projectMessageV2V3,
      projectMessageV2Legacy,
      projectTaskThreadMessageV1,
      projectTaskThreadMessage,
    ]
    for (const project of projections) {
      const projected = project(richMessage)
      expect('cards' in projected).toBe(false)
      expect('cardStates' in projected).toBe(false)
      for (const att of projected.attachments) {
        expect('width' in att).toBe(false)
        expect('height' in att).toBe(false)
        expect(attachmentSchema.safeParse(att).success).toBe(true)
      }
      expect(messageV2Schema.safeParse(projected).success).toBe(true)
    }

    const v1 = projectMessageV1(richMessage)
    expect(messageSchema.parse(v1)).toEqual(v1)
    expect('cards' in v1).toBe(false)
    expect('cardStates' in v1).toBe(false)
    expect(v1.attachments.every((att) => !('width' in att) && !('height' in att))).toBe(true)
    expect(v1.text).not.toContain('![')
    expect(v1.text).not.toContain('<img')

    const cardsUpdatedFrame = {
      version: 2 as const,
      kind: 'persistent' as const,
      type: 'message.cards_updated' as const,
      sessionId: 'primary-1',
      messageId: 'msg-rich',
      cardStates: [richCardState],
    }
    expect(projectFrameV1(cardsUpdatedFrame)).toBeUndefined()
  })

  it('extracts embed link title cleanly and spaces adjacent stripped media/links in replyPreview', () => {
    expect(replyPreview('请看 [Q3 预算对比](/api/attachments/att-1 "agent-embed")')).toBe('请看 Q3 预算对比')
    expect(replyPreview('![趋势图](/api/attachments/a)[预算模拟组件](/api/attachments/b "agent-embed")')).toBe('趋势图 预算模拟组件')
    expect(replyPreview('![图1](/api/attachments/a)![图2](/api/attachments/b)')).toBe('图1 图2')
    expect(replyPreview('[报表A](/api/attachments/a)[报表B](/api/attachments/b)')).toBe('报表A 报表B')
    expect(replyPreview('正在准备\n<agent-embed src="reports/pending/calc.html"></agent-embed>![趋势图](/api/attachments/a)')).toBe('正在准备 趋势图')
  })
})

describe('agent-embed and media type helpers', () => {
  it('extracts agent-embed tags outside markdown code blocks and inline code', () => {
    const text = [
      '前文',
      '<agent-embed src="reports/scope-1/chart.html"></agent-embed>',
      '```html',
      '<agent-embed src="reports/scope-1/in-fence.html"></agent-embed>',
      '```',
      '行内代码 `<agent-embed src="reports/scope-1/in-inline.html" />` 忽略',
      '第二个：<agent-embed src=\'reports/scope-1/kpi.html\' title="KPI 卡片" />',
      '<agent-embed></agent-embed>',
    ].join('\n')

    const embeds = extractAgentEmbeds(text)
    expect(embeds).toHaveLength(2)
    expect(embeds[0]).toMatchObject({
      src: 'reports/scope-1/chart.html',
      raw: '<agent-embed src="reports/scope-1/chart.html"></agent-embed>',
    })
    expect(text.slice(embeds[0]!.start, embeds[0]!.end)).toBe(embeds[0]!.raw)
    expect(embeds[1]).toMatchObject({
      src: 'reports/scope-1/kpi.html',
      title: 'KPI 卡片',
      raw: '<agent-embed src=\'reports/scope-1/kpi.html\' title="KPI 卡片" />',
    })
    expect(text.slice(embeds[1]!.start, embeds[1]!.end)).toBe(embeds[1]!.raw)
  })

  it('replaces complete and partial streaming agent-embed tags without touching code spans', () => {
    expect(replaceStreamingAgentEmbeds('结果：\n<agent-embed src="reports/s/a')).toBe('结果：\n正在准备交互组件…')
    expect(replaceStreamingAgentEmbeds('结果：\n<agent-embed src="reports/s/a.html"></agent-em')).toBe('结果：\n正在准备交互组件…')
    expect(replaceStreamingAgentEmbeds('结果：\n<agent-embed src="reports/s/a.html"></agent-embed>\n完成')).toBe('结果：\n正在准备交互组件…\n完成')
    expect(replaceStreamingAgentEmbeds('结果：\n<agent-embed src="reports/s/a.html" />', '[加载中]')).toBe('结果：\n[加载中]')
    expect(replaceStreamingAgentEmbeds('保留 `<agent-embed src="x.html" />` 与 <agent-embed-other>')).toBe(
      '保留 `<agent-embed src="x.html" />` 与 <agent-embed-other>',
    )
  })

  it('normalizes embed titles and identifies embed links and html media types', () => {
    expect(extractEmbedTitle('  Q3 &amp; Q4 [营收] (2026)  ')).toBe('Q3 & Q4 营收 (2026)')
    expect(extractEmbedTitle('   ', 'reports/s1/sales-dashboard.html')).toBe('sales-dashboard')
    expect(extractEmbedTitle(null, '')).toBe('交互组件')

    expect(isAgentEmbedLink(agentEmbedLinkTitle)).toBe(true)
    expect(isAgentEmbedLink(' agent-embed ')).toBe(true)
    expect(isAgentEmbedLink('other')).toBe(false)
    expect(isAgentEmbedLink(undefined)).toBe(false)

    expect(isHtmlMediaType('text/html')).toBe(true)
    expect(isHtmlMediaType('text/html; charset=utf-8')).toBe(true)
    expect(isHtmlMediaType('TEXT/HTML;charset=UTF-8')).toBe(true)
    expect(isHtmlMediaType('image/png')).toBe(false)
    expect(isHtmlMediaType('application/xhtml+xml')).toBe(false)
    expect(isHtmlMediaType(null)).toBe(false)
  })
})
