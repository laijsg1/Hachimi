// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TurnV2 } from '@hachimi/protocol'
import { emptyConversation } from '../src/framework/sync/thread-navigation.ts'

const mockState = vi.hoisted(() => ({
  status: 'connected' as 'connected' | 'reconnecting',
  gatewayVersion: 1,
  taskRevision: 1,
  requests: [] as Array<{
    gatewayVersion: number
    offset: number
    signal: AbortSignal
    resolve: (value: { tasks: TurnV2[]; total: number; running: boolean }) => void
  }>,
}))

vi.mock('../src/framework/sync/use-conversation.ts', () => ({
  useConversation: () => ({
    ...emptyConversation,
    status: mockState.status,
    gatewayVersion: mockState.gatewayVersion,
    taskRevision: mockState.taskRevision,
    threadViews: [],
  }),
  conversationActions: {
    taskPage: (gatewayVersion: number, offset: number, signal: AbortSignal) =>
      new Promise<{ tasks: TurnV2[]; total: number; running: boolean }>((resolve) => {
        mockState.requests.push({ gatewayVersion, offset, signal, resolve })
      }),
  },
}))

import { useTaskPage } from '../src/framework/sync/use-task-page.ts'

function flushMicrotasks() {
  return Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve())
}

describe('useTaskPage InvalidateSync coalescing', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mockState.status = 'connected'
    mockState.gatewayVersion = 1
    mockState.taskRevision = 1
    mockState.requests = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('coalesces burst taskRevision updates without aborting in-flight fetches, and aborts on disconnect or gateway switch', async () => {
    let latest!: ReturnType<typeof useTaskPage>
    function Harness() {
      latest = useTaskPage()
      return null
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(Harness))
        await flushMicrotasks()
      })
      expect(mockState.requests).toHaveLength(1)
      expect(mockState.requests[0]!.signal.aborted).toBe(false)

      // Burst taskRevision increments while first request is still pending
      for (const rev of [2, 3, 4]) {
        mockState.taskRevision = rev
        await act(async () => {
          root.render(createElement(Harness))
          await flushMicrotasks()
        })
      }
      // In-flight request was NEVER aborted, and no extra concurrent requests fired
      expect(mockState.requests).toHaveLength(1)
      expect(mockState.requests[0]!.signal.aborted).toBe(false)

      // Resolving first request triggers exactly 1 coalesced trailing refresh
      await act(async () => {
        mockState.requests[0]!.resolve({ tasks: [], total: 2, running: true })
        await flushMicrotasks()
      })
      expect(latest.total).toBe(2)
      expect(mockState.requests).toHaveLength(2)
      expect(mockState.requests[1]!.signal.aborted).toBe(false)

      await act(async () => {
        mockState.requests[1]!.resolve({ tasks: [], total: 0, running: false })
        await flushMicrotasks()
      })
      expect(latest.total).toBe(0)
      expect(mockState.requests).toHaveLength(2)

      // Switching gatewayVersion aborts the new in-flight request cleanly and resets stale total
      mockState.taskRevision = 5
      await act(async () => {
        root.render(createElement(Harness))
        await flushMicrotasks()
      })
      expect(mockState.requests).toHaveLength(3)
      expect(mockState.requests[2]!.signal.aborted).toBe(false)

      mockState.gatewayVersion = 2
      await act(async () => {
        root.render(createElement(Harness))
        await flushMicrotasks()
      })
      expect(mockState.requests[2]!.signal.aborted).toBe(true)
      expect(mockState.requests).toHaveLength(4)
      expect(mockState.requests[3]!.gatewayVersion).toBe(2)

      // Disconnecting aborts active request
      mockState.status = 'reconnecting'
      await act(async () => {
        root.render(createElement(Harness))
        await flushMicrotasks()
      })
      expect(mockState.requests[3]!.signal.aborted).toBe(true)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })

  it('does not trigger a duplicate sequential fetch on mount or reconnect when taskRevision is unchanged', async () => {
    function Harness() {
      useTaskPage()
      return null
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(Harness))
        await flushMicrotasks()
      })
      expect(mockState.requests).toHaveLength(1)

      // Resolving the initial request with no taskRevision bump must NOT fire a second request
      await act(async () => {
        mockState.requests[0]!.resolve({ tasks: [], total: 1, running: true })
        await flushMicrotasks()
      })
      expect(mockState.requests).toHaveLength(1)
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })
})
