import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DotComposerInput, shouldIgnorePastedFiles } from '../src/framework/components/DotComposerInput.tsx'
import { matchesNewTaskShortcut } from '../src/framework/components/use-task-pane.ts'
import { isDesktopRuntime, saveDownloadFile } from '../src/framework/native/desktop-runtime.ts'
import type { DesktopRuntime, LocalGatewayInfo, RemoteProfileSecret } from '../src/framework/native/desktop-runtime.ts'
import { createConversationStore } from '../src/framework/sync/conversation-store.ts'
import { deliverDownload } from '../src/framework/sync/use-download.ts'
import { isProtocolMismatchClose, protocolMismatchMessage, startWsClient } from '../src/framework/sync/ws-client.ts'
import { ToolGrants } from '../src/product/AppConnectorControls.tsx'
import { RuntimeModeSection } from '../src/product/ConnectionSettings.tsx'
import { DotWelcome } from '../src/product/DotThread.tsx'
import { PairedRemoteCard } from '../src/product/RemotePairing.tsx'
import { SessionConversation } from '../src/product/SessionConversation.tsx'
import { TaskDirectory, canPickLocalDirectory } from '../src/product/TaskThreadSetup.tsx'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Hydrogen Track C polish', () => {
  it('distinguishes macOS Finder file paste from rich-text preview paste', () => {
    const png = new File([new Uint8Array([1, 2, 3])], 'photo.png', { type: 'image/png' })
    const pdf = new File([new Uint8Array([4, 5, 6])], 'report.pdf', { type: 'application/pdf' })

    expect(shouldIgnorePastedFiles({
      types: ['Files', 'text/plain'],
      files: [png],
      getData: (type) => (type === 'text/plain' ? 'photo.png' : ''),
    })).toBe(false)

    expect(shouldIgnorePastedFiles({
      types: ['Files', 'text/plain', 'text/html'],
      files: [pdf],
      getData: (type) => (type === 'text/plain' ? 'report.pdf' : '<span>report.pdf</span>'),
    })).toBe(false)

    expect(shouldIgnorePastedFiles({
      types: ['text/plain', 'text/html', 'Files'],
      files: [png],
      getData: (type) => (type === 'text/plain' ? 'cell value' : '<table><tr><td>cell value</td></tr></table>'),
    })).toBe(true)

    expect(shouldIgnorePastedFiles({
      types: ['Files'],
      files: [png],
      getData: () => '',
    })).toBe(false)
  })

  it('renders disconnected composer clearly as disabled with explicit placeholder', () => {
    const disconnectedHtml = renderToStaticMarkup(createElement(DotComposerInput, {
      value: '',
      onChange: () => undefined,
      onSend: () => undefined,
      allowEmpty: false,
      uploading: false,
      disabled: true,
    }))
    expect(disconnectedHtml).toContain('data-disabled="true"')
    expect(disconnectedHtml).toContain('disabled=""')
    expect(disconnectedHtml).toContain('placeholder="连接已断开，重连后可继续发送…"')

    const connectedHtml = renderToStaticMarkup(createElement(DotComposerInput, {
      value: '',
      onChange: () => undefined,
      onSend: () => undefined,
      allowEmpty: false,
      uploading: false,
      disabled: false,
    }))
    expect(connectedHtml).not.toContain('data-disabled="true"')
    expect(connectedHtml).toContain('placeholder="给 Hachimi 发消息"')
  })

  it('hides local folder picker in remote mode and restricts Cmd+N to desktop', () => {
    const pick = async () => '/Users/demo/project'
    expect(canPickLocalDirectory(true, 'local', pick)).toBe(true)
    expect(canPickLocalDirectory(true, 'remote', pick)).toBe(false)
    expect(canPickLocalDirectory(false, 'local', pick)).toBe(false)

    vi.stubGlobal('__HACHIMI_DESKTOP_RUNTIME__', {
      isDesktop: true,
      pickDirectory: pick,
      startLocalGateway: vi.fn(),
      stopLocalGateway: vi.fn(),
      getLocalGatewayStatus: vi.fn(),
      readRemoteProfile: vi.fn(),
      writeRemoteProfile: vi.fn(),
      deleteRemoteProfile: vi.fn(),
      openExternalUrl: vi.fn(),
    } satisfies DesktopRuntime)

    const remoteHtml = renderToStaticMarkup(createElement(TaskDirectory, {
      directories: [],
      value: '',
      onChange: () => undefined,
      disabled: false,
      localMode: false,
    }))
    expect(remoteHtml).not.toContain('选择文件夹')

    const localHtml = renderToStaticMarkup(createElement(TaskDirectory, {
      directories: [],
      value: '',
      onChange: () => undefined,
      disabled: false,
      localMode: true,
    }))
    expect(localHtml).toContain('选择文件夹')

    expect(matchesNewTaskShortcut({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'n' }, true)).toBe(true)
    expect(matchesNewTaskShortcut({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'n' }, false)).toBe(false)
    expect(matchesNewTaskShortcut({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: true, key: 'k' }, false)).toBe(true)
    expect(matchesNewTaskShortcut({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, key: 'K' }, false)).toBe(true)
  })

  it('renders two-step confirmations, tool access toggle buttons, and local startup error recovery', () => {
    const pairingHtml = renderToStaticMarkup(createElement(PairedRemoteCard, {
      label: 'VPS',
      serverUrl: 'https://vps.example',
      status: 'connected',
      pending: false,
      onUnpair: () => undefined,
    }))
    expect(pairingHtml).toContain('取消配对')
    expect(pairingHtml).not.toContain('确认取消配对')

    const toolsHtml = renderToStaticMarkup(createElement(ToolGrants, {
      tools: [
        { name: 'read_item', description: 'Read', inputSchemaHash: 'a'.repeat(64), access: 'read', granted: true, schemaChanged: false },
        { name: 'write_item', description: 'Write', inputSchemaHash: 'b'.repeat(64), access: 'write', granted: false, schemaChanged: false },
      ],
      query: '',
      disabled: false,
      onChange: () => undefined,
    }))
    expect(toolsHtml).toContain('只读免批')
    expect(toolsHtml).toContain('写入需确认')
    expect(toolsHtml).toContain('切换 read_item 审批模式')
    expect(toolsHtml).toContain('切换 write_item 审批模式')

    const welcomeHtml = renderToStaticMarkup(createElement(DotWelcome, {
      authRevoked: false,
      unpaired: false,
      localError: { message: '本地网关端口被占用', retry: () => undefined, openSettings: () => undefined },
      agyLoginNeeded: false,
      agyUnavailable: false,
      onLogin: () => undefined,
      onPair: () => undefined,
    }))
    expect(welcomeHtml).toContain('本地网关端口被占用')
    expect(welcomeHtml).toContain('重试启动')
    expect(welcomeHtml).toContain('打开设置')

    const settingsHtml = renderToStaticMarkup(createElement(RuntimeModeSection, {
      runtimeMode: 'local',
      onSwitch: () => undefined,
    }))
    expect(settingsHtml).not.toContain('确认切换')
    expect(settingsHtml).toContain('远程 VPS')

    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
    const historyGateway = {
      status: 'connected',
      gatewayVersion: 1,
      capabilities: null,
      primaryRoute: 0,
      threadRoute: 0,
      pushTarget: undefined,
      isDesktop: false,
      runtimeMode: 'remote',
      recentDirectories: [],
      config: null,
      connection: { serverUrl: 'https://vps.example', bearerToken: 'tok' },
      activeTasks: [],
      activeTasksTotal: 0,
      dots: {},
      replyPreviews: {},
      permissions: [],
      messages: [{
        id: 'm1', seq: 1, turnId: null, sessionId: 's1', localId: null, createdAtMs: Date.now(),
        role: 'user', text: '历史消息', attachments: [],
      }],
      oldestLoadedSeq: 1,
      viewingHistory: false,
      paging: false,
      error: null,
      submitting: false,
      unavailable: false,
    } as unknown as Parameters<typeof SessionConversation>[0]['gateway']
    const conversationHtml = renderToStaticMarkup(createElement(SessionConversation, {
      gateway: historyGateway,
      state: historyGateway,
      visible: true,
      notices: {
        authRevoked: false,
        unpaired: false,
        agyLoginNeeded: true,
        agyUnavailable: false,
        onLogin: () => undefined,
        onPair: () => undefined,
      },
    }))
    expect(conversationHtml).toContain('登录 Antigravity')
    expect(conversationHtml).toContain('历史消息')
  })

  it('stops WS reconnect loop and surfaces protocol mismatch error in conversation store', async () => {
    vi.useFakeTimers()
    expect(isProtocolMismatchClose({ code: 4000, reason: '' })).toBe(true)
    expect(isProtocolMismatchClose({ code: 4099, reason: '' })).toBe(true)
    expect(isProtocolMismatchClose({ code: 1008, reason: 'Unsupported protocol version' })).toBe(true)
    expect(isProtocolMismatchClose({ code: 1001, reason: 'going away' })).toBe(false)

    class FakeSocket {
      static OPEN = 1
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      send = vi.fn()
      close = vi.fn()
    }
    const sockets: FakeSocket[] = []
    vi.stubGlobal('WebSocket', class extends FakeSocket {
      constructor() {
        super()
        sockets.push(this)
      }
    })
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => true }))
    vi.stubGlobal('window', new EventTarget())

    const onStatus = vi.fn()
    const onProtocolMismatch = vi.fn()
    const controller = new AbortController()
    startWsClient({
      origin: 'https://gateway.example',
      ticket: async () => ({ ticket: 't-1', expiresAtMs: Date.now() + 60_000 }),
      signal: controller.signal,
      onStatus,
      onFrame: () => undefined,
      onOpen: () => undefined,
      onProtocolMismatch,
    })

    await vi.waitFor(() => expect(sockets).toHaveLength(1))
    sockets[0]!.onclose?.({ code: 4002, reason: 'protocol_mismatch' } as CloseEvent)
    expect(onStatus).toHaveBeenCalledWith('unconfigured')
    expect(onProtocolMismatch).toHaveBeenCalledWith(protocolMismatchMessage)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(sockets).toHaveLength(1)

    const profile: RemoteProfileSecret = {
      origin: 'https://gateway.example', deviceId: 'dev-1', bearer: 'tok', label: 'VPS', role: 'owner',
    }
    const desktop: DesktopRuntime = {
      isDesktop: false,
      startLocalGateway: vi.fn(),
      stopLocalGateway: vi.fn(),
      getLocalGatewayStatus: vi.fn(async () => null),
      readRemoteProfile: vi.fn(async () => profile),
      writeRemoteProfile: vi.fn(),
      deleteRemoteProfile: vi.fn(),
      openExternalUrl: vi.fn(),
    }
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => {
        if (key === 'hachimi.preferences') return JSON.stringify({ runtimeMode: 'remote', usePairedRemote: true })
        if (key === 'hachimi.remote-profile') return JSON.stringify(profile)
        return null
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ticket: 't-2', expiresAtMs: Date.now() + 60_000 })))
    const store = createConversationStore(desktop)
    await store.restoreCredentials()
    await vi.waitFor(() => expect(sockets).toHaveLength(2))
    sockets[1]!.onclose?.({ code: 4005, reason: '' } as CloseEvent)
    expect(store.snapshot()).toMatchObject({ status: 'unconfigured', error: protocolMismatchMessage })
    controller.abort()
  })

  it('surfaces local gateway startup failures in conversation store', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    })
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
    vi.stubGlobal('window', new EventTarget())

    const desktop: DesktopRuntime = {
      isDesktop: true,
      startLocalGateway: vi.fn(async (): Promise<LocalGatewayInfo> => { throw new Error('本地网关启动失败：端口冲突') }),
      stopLocalGateway: vi.fn(),
      getLocalGatewayStatus: vi.fn(async () => null),
      readRemoteProfile: vi.fn(async () => null),
      writeRemoteProfile: vi.fn(),
      deleteRemoteProfile: vi.fn(),
      openExternalUrl: vi.fn(),
    }
    const store = createConversationStore(desktop)
    const message = await store.restoreCredentials()
    expect(message).toBe('本地网关启动失败：端口冲突')
    expect(store.snapshot()).toMatchObject({
      error: '本地网关启动失败：端口冲突',
      localGateway: { running: false, error: '本地网关启动失败：端口冲突' },
    })
  })

  it('routes desktop downloads through saveDownloadFile and falls back only when unavailable', async () => {
    expect(isDesktopRuntime()).toBe(false)
    expect(await saveDownloadFile('report.md', 'aGVsbG8=')).toBeNull()

    const save = vi.fn(async () => '/Users/demo/Downloads/report.md')
    vi.stubGlobal('__HACHIMI_DESKTOP_RUNTIME__', {
      isDesktop: true,
      saveDownloadFile: save,
      startLocalGateway: vi.fn(),
      stopLocalGateway: vi.fn(),
      getLocalGatewayStatus: vi.fn(),
      readRemoteProfile: vi.fn(),
      writeRemoteProfile: vi.fn(),
      deleteRemoteProfile: vi.fn(),
      openExternalUrl: vi.fn(),
    } satisfies DesktopRuntime)
    expect(isDesktopRuntime()).toBe(true)

    const blob = new Blob(['# Report\n测试'], { type: 'text/markdown' })
    await deliverDownload(blob, 'report.md', new AbortController().signal)
    expect(save).toHaveBeenCalledOnce()
    const [fileName, base64] = save.mock.calls[0] as unknown as [string, string]
    expect(fileName).toBe('report.md')
    expect(Buffer.from(base64, 'base64').toString('utf8')).toBe('# Report\n测试')

    vi.stubGlobal('__HACHIMI_DESKTOP_RUNTIME__', {
      isDesktop: true,
      startLocalGateway: vi.fn(),
      stopLocalGateway: vi.fn(),
      getLocalGatewayStatus: vi.fn(),
      readRemoteProfile: vi.fn(),
      writeRemoteProfile: vi.fn(),
      deleteRemoteProfile: vi.fn(),
      openExternalUrl: vi.fn(),
    } satisfies DesktopRuntime)
    const click = vi.fn()
    const remove = vi.fn()
    const link = { href: '', download: '', click, remove }
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:fallback'), revokeObjectURL: vi.fn() })
    vi.stubGlobal('document', {
      createElement: vi.fn(() => link),
      body: { append: vi.fn() },
    })
    await deliverDownload(new Blob(['fallback']), 'fallback.txt', new AbortController().signal)
    expect(link.download).toBe('fallback.txt')
    expect(click).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledOnce()
  })
})
