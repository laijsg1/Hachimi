// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LANGUAGE_STORAGE_KEY, syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'

const appsState = {
  data: null as unknown,
  busy: false,
  error: null as string | null,
  locked: false,
  reload: vi.fn(async () => undefined),
}

const mcpState = {
  data: null as { servers: never[] } | null,
  busy: false,
  error: null as string | null,
  failure: null as string | null,
  retry: vi.fn(),
  setEnabled: vi.fn(async () => undefined),
  test: vi.fn(async () => undefined),
  remove: vi.fn(async () => undefined),
  startOauth: vi.fn(async () => ({ authorizeUrl: '', state: '', expiresAtMs: 0 })),
  completeOauth: vi.fn(async () => undefined),
}

vi.mock('../src/framework/sync/use-apps.ts', () => ({
  useApps: () => appsState,
}))

vi.mock('../src/framework/sync/use-ambient.ts', () => ({
  useAmbient: () => ({
    retry: vi.fn(),
  }),
}))

vi.mock('../src/framework/sync/use-mcp-servers.ts', () => ({
  useMcpServers: () => mcpState,
}))

vi.mock('../src/product/ComposioAppsPanel.tsx', () => ({
  ComposioAppsPanel: () => createElement('div', { 'data-testid': 'composio-panel' }, 'Composio'),
}))

const { AppsCenter } = await import('../src/product/AppsCenter.tsx')

const connection = { serverUrl: 'https://gateway.example', bearerToken: 'tok', scopeKey: 'test' }

async function mountAppsCenter(props: { connected?: boolean; revision?: number; ambientRevision?: number } = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = async (next: { connected?: boolean; revision?: number; ambientRevision?: number } = {}) => {
    await act(async () => {
      root.render(createElement(AppsCenter, {
        connection,
        connected: next.connected ?? props.connected ?? true,
        revision: next.revision ?? props.revision ?? 0,
        ambientRevision: next.ambientRevision ?? props.ambientRevision ?? 0,
      }))
    })
  }
  await render()
  return {
    host,
    render,
    tabButton: (label: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('.panel-segments button'))
      .find((button) => button.textContent === label)!,
    close: async () => {
      await act(async () => { root.unmount() })
      host.remove()
    },
  }
}

beforeEach(() => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'zh-CN')
  syncI18nFromEnvironment()
  appsState.data = null
  appsState.busy = false
  appsState.error = null
  appsState.locked = false
  appsState.reload.mockClear()
  mcpState.data = null
  mcpState.busy = false
  mcpState.error = null
  mcpState.failure = null
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.removeItem(LANGUAGE_STORAGE_KEY)
  syncI18nFromEnvironment()
  document.body.innerHTML = ''
})

describe('AppsCenter', () => {
  it('hides Composio loading and error status on the Custom MCP tab while keeping MCP loading visible', async () => {
    appsState.busy = true
    appsState.error = '读取连接应用失败'
    const view = await mountAppsCenter()
    try {
      // Connected apps tab shows both Composio error and loading status
      expect(view.host.textContent).toContain('读取连接应用失败')
      expect(view.host.textContent).toContain('正在读取应用…')

      // Switch to Custom MCP tab -> only MCP loading is visible, no duplicate Composio loading/error
      await act(async () => { view.tabButton('自定义 MCP').click() })
      expect(view.host.textContent).toContain('正在读取 MCP 服务器…')
      expect(view.host.textContent).not.toContain('正在读取应用…')
      expect(view.host.textContent).not.toContain('读取连接应用失败')
      expect(view.host.querySelectorAll('[role="status"]')).toHaveLength(1)
      expect(view.host.querySelectorAll('[role="alert"]')).toHaveLength(0)

      // Switching back to Connected apps tab exposes outstanding Composio error and loading state again
      await act(async () => { view.tabButton('连接应用').click() })
      expect(view.host.textContent).toContain('读取连接应用失败')
      expect(view.host.textContent).toContain('正在读取应用…')
    } finally {
      await view.close()
    }
  })

  it('keeps the shared vault-locked alert visible when vault locks while the Custom MCP tab is active', async () => {
    appsState.busy = true
    const view = await mountAppsCenter()
    try {
      await act(async () => { view.tabButton('自定义 MCP').click() })
      expect(view.host.textContent).toContain('正在读取 MCP 服务器…')

      appsState.locked = true
      appsState.busy = false
      await view.render({ revision: 1 })

      const alerts = Array.from(view.host.querySelectorAll('[role="alert"]')).map((node) => node.textContent)
      expect(alerts).toHaveLength(1)
      expect(alerts[0]).toContain('保险库')
      expect(view.host.textContent).not.toContain('正在读取 MCP 服务器…')
    } finally {
      await view.close()
    }
  })
})
