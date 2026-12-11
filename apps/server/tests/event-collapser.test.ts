import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { EventCollapser } from '../src/acp/event-collapser.ts'
import { toolKinds } from '../src/acp/session-updates.ts'

const privateFields = 'private-tool-json-9c56'
const rawUpdate = fc.record({
  sessionId: fc.string(),
  update: fc.record({
    sessionUpdate: fc.oneof(fc.constantFrom('tool_call', 'tool_call_update', 'agent_thought_chunk', 'future_update'), fc.string()),
    toolCallId: fc.oneof(fc.string(), fc.jsonValue()),
    title: fc.constantFrom(null, '', privateFields),
    kind: fc.oneof(fc.constantFrom(...toolKinds), fc.jsonValue()),
    status: fc.jsonValue(),
    rawInput: fc.constant({ token: privateFields }),
    rawOutput: fc.constant({ output: privateFields }),
    content: fc.constant({ type: 'text', text: privateFields }),
  }),
})

describe('EventCollapser properties', () => {
  it('accepts arbitrary wire values and keeps private content out of progress', () => {
    const labels = new Set(['正在查阅网页与资料…', '正在整理报告…', '正在后台处理…'])
    fc.assert(fc.property(fc.array(fc.oneof(rawUpdate, fc.jsonValue())), (updates) => {
      const collapser = new EventCollapser()
      for (const raw of updates) {
        const output = collapser.consume(raw)
        if (!output) continue
        expect(Object.keys(output).sort()).toEqual(output.type === 'progress' ? (output.summary ? ['label', 'summary', 'type'] : ['label', 'type']) : ['text', 'type'])
        if (output.type === 'progress') expect(labels.has(output.label)).toBe(true)
        expect(JSON.stringify(output)).not.toContain(privateFields)
      }
    }), { numRuns: 160 })
  })

  it('merges out-of-order patches by session and tool, exposing only safe option IDs and fixed summaries', () => {
    fc.assert(fc.property(fc.constantFrom(...toolKinds), fc.boolean(), fc.string({ minLength: 1 }), (kind, reversed, optionId) => {
      const collapser = new EventCollapser()
      const common = { toolCallId: 'same-tool', rawInput: { password: privateFields } }
      const events = [
        { ...common, sessionUpdate: 'tool_call', kind, title: privateFields },
        { ...common, sessionUpdate: 'tool_call_update', title: null },
      ]
      for (const update of reversed ? events.reverse() : events) collapser.consume({ sessionId: 'first', update })
      const always = { kind: 'allow_always', optionId: optionId + '-always', name: privateFields }
      const options = [
        always,
        { kind: 'allow_once', optionId, name: privateFields },
        { kind: 'reject_once', optionId: optionId + '-reject', name: privateFields },
        { kind: 'reject_always', optionId: optionId + '-reject-always', name: privateFields },
      ]
      const result = collapser.permission({ sessionId: 'first', toolCall: common, options })
      const unknown = collapser.permission({ sessionId: 'second', toolCall: common, options })
      const expectedOptions = [
        { kind: 'allow_always', optionId: optionId + '-always' },
        { kind: 'allow_once', optionId },
        { kind: 'reject_once', optionId: optionId + '-reject' },
      ]
      expect(unknown).toEqual({ action: '执行工具操作', targetSummary: '执行器工具', options: expectedOptions })
      expect(collapser.permission({
        sessionId: 'second', toolCall: common, options: [...options, { kind: 'reject_once', optionId: 'reject' }],
      })).toEqual({ action: '执行工具操作', targetSummary: '执行器工具', options: [...expectedOptions, { kind: 'reject_once', optionId: 'reject' }] })
      expect(result.options).toEqual(expectedOptions)
      expect(JSON.stringify({ ...result, options: [] })).not.toContain(privateFields)
      expect(collapser.permission({
        sessionId: 'first', toolCall: common, options: [always, always],
      }).options).toEqual([])
      expect(collapser.consume({ sessionId: 'first', update: { sessionUpdate: 'future_update', ...common } })).toBeUndefined()
    }), { numRuns: 150 })
  })

  it('maps explicitly unsupported kinds to fallback action and preserves valid options', () => {
    const collapser = new EventCollapser()
    const sessionId = 'session'
    const toolCallId = 'tool'
    collapser.consume({ sessionId, update: { sessionUpdate: 'tool_call', toolCallId, kind: 'read' } })
    const permission = {
      sessionId, toolCall: { toolCallId, kind: 'future-kind', title: privateFields },
      options: [{ kind: 'allow_always', optionId: 'allow' }],
    }
    expect(collapser.permission(permission as Parameters<EventCollapser['permission']>[0]))
      .toEqual({ action: '执行工具操作', targetSummary: '执行器工具', options: [{ kind: 'allow_always', optionId: 'allow' }] })
  })
})

it('uses controlled labels from live ACP steps without exposing navigation URLs', () => {
  const collapser = new EventCollapser()
  const consume = (update: object) => collapser.consume({ sessionId: 'progress', update })
  expect(consume({
    sessionUpdate: 'tool_call', toolCallId: 'navigate', kind: 'other', name: 'mcp_hachimi_a1234567_browser_navigate',
    status: 'in_progress', rawInput: { url: 'https://example.com/private?token=secret#cookie', cookie: privateFields },
  })).toHaveProperty('summary', '正在云电脑浏览器打开目标网站。')
  expect(consume({ sessionUpdate: 'tool_call_update', toolCallId: 'navigate', status: 'completed' })).not.toHaveProperty('summary')
  expect(consume({
    sessionUpdate: 'tool_call_update', toolCallId: 'navigate', rawInput: { url: 'https://another.example/' },
  })).not.toHaveProperty('summary')
  expect(consume({
    sessionUpdate: 'tool_call', toolCallId: 'pending', kind: 'execute', status: 'pending',
  })).not.toHaveProperty('summary')
  expect(consume({
    sessionUpdate: 'tool_call_update', toolCallId: 'pending', status: 'in_progress',
  })).toHaveProperty('summary', '正在后台处理…')
  expect(consume({
    sessionUpdate: 'tool_call', toolCallId: 'cmd', kind: 'execute', name: 'run_command', status: 'in_progress',
  })).toHaveProperty('summary', '正在执行终端命令检查状态。')
  expect(consume({
    sessionUpdate: 'tool_call', toolCallId: 'gmail', kind: 'execute', name: 'mcp_composio_gmail_list_messages', status: 'in_progress',
    rawInput: { q: privateFields },
  })).toHaveProperty('summary', '正在调用 Gmail 工具。')
  expect(consume({
    sessionUpdate: 'tool_call', toolCallId: 'notion', kind: 'other', name: 'call_mcp_tool', rawInput: { ServerName: 'notion', ToolName: 'search' }, status: 'in_progress',
  })).toHaveProperty('summary', '正在调用 Notion 工具。')
  expect(consume({
    sessionUpdate: 'tool_call', toolCallId: 'calendar', kind: 'other', name: 'mcp_google_calendar_list_events', status: 'in_progress',
  })).toHaveProperty('summary', '正在调用日历工具。')
  expect(consume({
    sessionUpdate: 'tool_call', toolCallId: 'vault', kind: 'other', name: 'mcp_hachimi_1234_vault_op_read', status: 'in_progress',
  })).toHaveProperty('summary', '正在调用工作台工具。')
  expect(consume({
    sessionUpdate: 'tool_call', toolCallId: 'other-mcp', kind: 'other', name: 'mcp_custom_connector_ping', status: 'in_progress',
  })).toHaveProperty('summary', '正在调用外部应用工具。')
  expect(consume({
    sessionUpdate: 'tool_call', toolCallId: 'unsafe', title: 'browser_navigate (https://user:secret@example.com)',
    rawInput: { url: 'https://user:secret@example.com/private' }, status: 'in_progress',
  })).toHaveProperty('summary', '正在云电脑浏览器打开目标网站。')
  expect(consume({
    sessionUpdate: 'tool_call_update', toolCallId: 'click', name: 'browser_fill_form', status: 'in_progress',
    rawInput: { value: privateFields },
  })).toHaveProperty('summary', '目标网站已打开，正在操作页面。')
  expect(consume({
    sessionUpdate: 'plan', entries: [
      { status: 'completed', content: '检索网页资料' },
      { status: 'in_progress', content: '写入报告 ' + privateFields },
    ],
  })).not.toHaveProperty('summary')
  expect(consume({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '我先读取工作区 ' + privateFields } }))
    .not.toHaveProperty('summary')
  expect(consume({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: privateFields } })).not.toHaveProperty('summary')
  expect(consume({ sessionUpdate: 'plan', entries: [{ status: 'pending', content: '执行终端命令' }] })).not.toHaveProperty('summary')
})


it('enters reading and reporting phases only after distinct completed tool events in the same session', () => {
  const collapser = new EventCollapser()
  const step = (kind: 'search' | 'fetch' | 'edit', status: string, sessionId = 'worker') => {
    const event = collapser.consumeUpdate({ type: 'tool_call_update', toolCallId: kind, kind, status, sessionId })
    return event.type === 'progress' ? event.summary : undefined
  }
  step('search', 'in_progress')
  expect(step('fetch', 'in_progress')).toBe('正在读取网页内容。')
  step('search', 'failed')
  expect(step('fetch', 'in_progress')).toBe('正在读取网页内容。')
  step('search', 'completed')
  step('search', 'completed')
  expect(step('fetch', 'in_progress', 'sibling')).toBe('正在读取网页内容。')
  expect(step('fetch', 'in_progress')).toBe('已完成检索，正在逐条核对内容。')
  expect(step('edit', 'in_progress')).toBe('正在整理并写入报告文件。')
  step('fetch', 'completed')
  expect(step('edit', 'in_progress')).toBe('已核对资料，正在整理报告。')
})

it('uses a concise tool description without exposing shell arguments or credentials', () => {
  const collapser = new EventCollapser()
  const tool = { sessionUpdate: 'tool_call', name: 'run_command', kind: 'execute', status: 'in_progress' }
  const witness = 'PRIVATE_TOKEN=secret-test-value'
  const run = (description: string, id: string) => collapser.consume({ sessionId: 'worker', update: {
    ...tool, toolCallId: id, rawInput: { Description: description, CommandLine: witness + ' ' + 'x'.repeat(16000) },
  } })
  expect(run('Inspect the repository status', 'safe')).toMatchObject({ summary: 'Inspect the repository status' })
  const rejected = run('Execute ' + witness, 'unsafe')
  expect(rejected).toMatchObject({ summary: '正在执行终端命令检查状态。' })
  expect(JSON.stringify(rejected)).not.toContain('secret-test-value')
})

it.each([{ input: 'missing', options: undefined }, { input: 'empty', options: [] }])(
  'creates clickable fallback options for unknown tools with $input ACP choices', ({ options }) => {
    const collapser = new EventCollapser()
    expect(collapser.permission({ sessionId: 'worker', toolCall: { toolCallId: 'unexpected' }, options })).toMatchObject({
      action: expect.any(String),
      options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
    })
  },
)
