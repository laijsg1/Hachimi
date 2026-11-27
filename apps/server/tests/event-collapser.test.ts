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
  it('accepts arbitrary wire values and emits only fixed labels for tool and thought updates', () => {
    const labels = new Set(['正在查阅网页与资料…', '正在整理报告…', '正在后台处理…'])
    fc.assert(fc.property(fc.array(fc.oneof(rawUpdate, fc.jsonValue())), (updates) => {
      const collapser = new EventCollapser()
      for (const raw of updates) {
        const output = collapser.consume(raw)
        if (!output) continue
        expect(Object.keys(output).sort()).toEqual(output.type === 'progress' ? ['label', 'type'] : ['text', 'type'])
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
      expect(unknown).toEqual({ action: null, targetSummary: null, options: [] })
      expect(collapser.permission({
        sessionId: 'second', toolCall: common, options: [...options, { kind: 'reject_once', optionId: 'reject' }],
      })).toEqual(unknown)
      expect(result.options).toEqual(kind === 'think' || kind === 'other' ? [] : [
        { kind: 'allow_always', optionId: optionId + '-always' },
        { kind: 'allow_once', optionId },
        { kind: 'reject_once', optionId: optionId + '-reject' },
      ])
      expect(JSON.stringify({ ...result, options: [] })).not.toContain(privateFields)
      expect(collapser.permission({
        sessionId: 'first', toolCall: common, options: [always, always],
      }).options).toEqual([])
      expect(collapser.consume({ sessionId: 'first', update: { sessionUpdate: 'future_update', ...common } })).toBeUndefined()
    }), { numRuns: 150 })
  })

  it('rejects an explicitly unsupported kind even when an earlier update identified the tool', () => {
    const collapser = new EventCollapser()
    const sessionId = 'session'
    const toolCallId = 'tool'
    collapser.consume({ sessionId, update: { sessionUpdate: 'tool_call', toolCallId, kind: 'read' } })
    const permission = {
      sessionId, toolCall: { toolCallId, kind: 'future-kind', title: privateFields },
      options: [{ kind: 'allow_always', optionId: 'allow' }],
    }
    expect(collapser.permission(permission as Parameters<EventCollapser['permission']>[0]))
      .toEqual({ action: null, targetSummary: null, options: [] })
  })
})
