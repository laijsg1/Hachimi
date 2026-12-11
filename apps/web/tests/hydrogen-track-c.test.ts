import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DotComposerInput, shouldIgnorePastedFiles } from '../src/framework/components/DotComposerInput.tsx'
import { prepareAttachment } from '../src/framework/components/attachment-files.ts'
import { vncQualityLevels } from '../src/framework/components/VncCanvas.tsx'
import { matchesNewTaskShortcut } from '../src/framework/components/use-task-pane.ts'
import { syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import { translatePermissionTarget } from '../src/framework/i18n/server-text.ts'
import { isDesktopRuntime, saveDownloadFile } from '../src/framework/native/desktop-runtime.ts'
import type { DesktopRuntime, LocalGatewayInfo, RemoteProfileSecret } from '../src/framework/native/desktop-runtime.ts'
import { wakeNativeConnection } from '../src/framework/native/app-lifecycle.ts'
import { createConversationStore } from '../src/framework/sync/conversation-store.ts'
import { clearPreviewCache, getCachedPreview, normalizePreviewBlob, setCachedPreview } from '../src/framework/sync/use-attachments.ts'
import { deliverDownload } from '../src/framework/sync/use-download.ts'
import { isProtocolMismatchClose, protocolMismatchMessage, startWsClient } from '../src/framework/sync/ws-client.ts'
import { ToolGrants } from '../src/product/AppConnectorControls.tsx'
import { RuntimeModeSection } from '../src/product/ConnectionSettings.tsx'
import { DotWelcome } from '../src/product/DotThread.tsx'
import { PermissionCard } from '../src/product/PermissionCard.tsx'
import { PairedRemoteCard } from '../src/product/RemotePairing.tsx'
import { SessionConversation } from '../src/product/SessionConversation.tsx'
import { TaskDirectory, canPickLocalDirectory } from '../src/product/TaskThreadSetup.tsx'

beforeEach(() => {
  vi.stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' })
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  syncI18nFromEnvironment()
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

    const submittingHtml = renderToStaticMarkup(createElement(DotComposerInput, {
      value: '发送中的草稿',
      onChange: () => undefined,
      onSend: () => undefined,
      allowEmpty: false,
      uploading: false,
      disabled: true,
      disconnected: false,
    }))
    expect(submittingHtml).not.toContain('data-disabled="true"')
    expect(submittingHtml).toContain('readOnly=""')
    expect(submittingHtml).toContain('aria-busy="true"')
    expect(submittingHtml).not.toMatch(/<textarea[^>]*disabled=/u)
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
      runtimeMode: 'remote',
      onSwitch: () => undefined,
    }))
    expect(settingsHtml).not.toContain('确认切换')
    expect(settingsHtml).toContain('远程 VPS')
    expect(settingsHtml).toContain('默认推荐远程 VPS 享完整云电脑与全天候在线；本机模式为轻量本机运行')
    expect(settingsHtml.indexOf('远程 VPS')).toBeLessThan(settingsHtml.indexOf('本机模式'))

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
    expect(onProtocolMismatch).toHaveBeenCalledWith(protocolMismatchMessage())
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
    expect(store.snapshot()).toMatchObject({ status: 'unconfigured', error: protocolMismatchMessage() })
    controller.abort()
  })

  it('surfaces local gateway startup failures in conversation store', async () => {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'hachimi.preferences' ? JSON.stringify({ runtimeMode: 'local' }) : null,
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

  it('compresses >300KB or >1600px images, preserves GIF, normalizes MIME, and enforces 24-entry LRU preview cache', async () => {
    clearPreviewCache()
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:mock'), revokeObjectURL: vi.fn() })
    vi.stubGlobal('Image', class {
      src = ''
      naturalWidth = 2400
      naturalHeight = 1200
      decode = vi.fn(async () => undefined)
    })
    const widths: number[] = []
    const qualities: (number | undefined)[] = []
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ fillStyle: '', fillRect: vi.fn(), drawImage: vi.fn() }),
        toBlob(cb: (blob: Blob | null) => void, _type?: string, quality?: number) {
          widths.push((this as { width: number }).width)
          qualities.push(quality)
          cb(new Blob([new Uint8Array(64_000)], { type: 'image/jpeg' }))
        },
      }),
    })
    const mediumPhoto = new File([new Uint8Array(350 * 1024)], 'photo.png', { type: 'image/png' })
    const compressed = await prepareAttachment(mediumPhoto, new AbortController().signal)
    expect(compressed.name).toBe('photo.jpg')
    expect(compressed.type).toBe('image/jpeg')
    expect(widths[0]).toBe(1600)
    expect(qualities[0]).toBe(0.8)

    const gif = new File([new Uint8Array(400 * 1024)], 'anim.gif', { type: 'image/gif' })
    const keptGif = await prepareAttachment(gif, new AbortController().signal)
    expect(keptGif.name).toBe('anim.gif')
    expect(keptGif.type).toBe('image/gif')

    const emptyMime = normalizePreviewBlob(new Blob([new Uint8Array(8)], { type: '' }), 'image/png; charset=utf-8')
    expect(emptyMime.type).toBe('image/png')

    for (let i = 0; i < 26; i++) {
      setCachedPreview(1, { id: `att-${i}`, url: `/api/attachments/att-${i}`, mediaType: 'image/png' }, new Blob([new Uint8Array(4)], { type: 'image/png' }))
    }
    expect(getCachedPreview(1, { id: 'att-0', url: '/api/attachments/att-0' })).toBeUndefined()
    expect(getCachedPreview(1, { id: 'att-1', url: '/api/attachments/att-1' })).toBeUndefined()
    expect(getCachedPreview(1, { id: 'att-25', url: '/api/attachments/att-25' })).toBeDefined()
    clearPreviewCache()
  })

  it('renders streamlined PermissionCard with prettified JSON and single reject or cancel fallback', () => {
    const withReject = renderToStaticMarkup(createElement(PermissionCard, {
      title: '部署检查',
      connected: true,
      onResolve: async () => undefined,
      permission: {
        id: 'perm-1',
        turnId: 'turn-1',
        sessionId: 'sess-1',
        toolCallId: 'call-1',
        status: 'pending',
        createdAtMs: 1000,
        expiresAtMs: 61_000,
        runEpoch: 'epoch-1',
        action: '删除自定义 MCP 服务器',
        targetSummary: '{"id":"123e4567-e89b-12d3-a456-426614174000","endpoint":"https://mcp.example"}',
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'allow_always', kind: 'allow_always' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      },
    }))
    expect(withReject).toContain('需要你的确认')
    expect(withReject).toContain('部署检查')
    expect(withReject).toContain('id：123e4567-e89b-12d3-a456-426614174000')
    expect(withReject).toContain('允许执行')
    expect(withReject).toContain('本会话同类允许')
    expect(withReject).toContain('>拒绝<')
    expect(withReject).not.toContain('>取消<')

    const withoutReject = renderToStaticMarkup(createElement(PermissionCard, {
      title: '读取授权',
      connected: true,
      onResolve: async () => undefined,
      permission: {
        id: 'perm-2',
        turnId: 'turn-2',
        sessionId: 'sess-1',
        toolCallId: 'call-2',
        status: 'pending',
        createdAtMs: 1000,
        expiresAtMs: 61_000,
        runEpoch: 'epoch-1',
        action: '确认操作',
        targetSummary: null,
        options: [{ optionId: 'allow_once', kind: 'allow_once' }],
      },
    }))
    expect(withoutReject).not.toContain('>拒绝<')
    expect(withoutReject).toContain('>取消<')

    const longTitle = '为 GitHub 仓库授权写入权限（保留原有内容并检查单行省略与完整提示）'
    const headerHtml = renderToStaticMarkup(createElement(PermissionCard, {
      title: longTitle,
      connected: true,
      onResolve: async () => undefined,
      permission: {
        id: 'perm-3',
        turnId: 'turn-3',
        sessionId: 'sess-1',
        toolCallId: 'call-3',
        status: 'pending',
        createdAtMs: 1000,
        expiresAtMs: 61_000,
        runEpoch: 'epoch-1',
        action: 'GITHUB_CREATE_AN_ISSUE',
        targetSummary: [
          '目标服务：Managed GitHub',
          '操作内容：GITHUB_CREATE_AN_ISSUE',
          '涉及字段：body, owner, repo, title',
          '参数预览：owner: moka；repo: hachimi；title: Fix；body: https://example.test/' + 'a'.repeat(120),
          '确认原因：该操作将向外部服务写入或修改数据，需要你确认后再执行。',
        ].join('\n'),
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      },
    }))
    expect(headerHtml).toContain(`title="${longTitle}"`)
    expect(headerHtml).toContain('shrink-0')
    expect(headerHtml).toContain('flex-1 truncate')
    expect(headerHtml).toContain('[overflow-wrap:anywhere]')

    const enTarget = translatePermissionTarget([
      '目标服务：Managed GitHub',
      '操作内容：GITHUB_CREATE_AN_ISSUE',
      '涉及字段：无',
      '参数预览：title: Fix',
      '确认原因：该操作将向外部服务写入或修改数据，需要你确认后再执行。',
    ].join('\n'), 'en')
    expect(enTarget).toContain('Target service: Managed GitHub')
    expect(enTarget).toContain('Action: GITHUB_CREATE_AN_ISSUE')
    expect(enTarget).toContain('Fields: None')
    expect(enTarget).toContain('Parameter preview: title: Fix')
    expect(enTarget).toContain('Reason: This action writes or modifies data in an external service')
  })

  it('uses fixed 15s WS handshake, probes healthy OPEN socket on wake without killing it, and maps VNC quality levels', async () => {
    vi.useFakeTimers()
    expect(vncQualityLevels('fluid', true)).toEqual({ qualityLevel: 4, compressionLevel: 6 })
    expect(vncQualityLevels('fluid', false)).toEqual({ qualityLevel: 5, compressionLevel: 5 })
    expect(vncQualityLevels('sharp', true)).toEqual({ qualityLevel: 7, compressionLevel: 3 })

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
    const controller = new AbortController()
    startWsClient({
      origin: 'https://gateway.example',
      // Simulate severe negative client clock skew
      ticket: async () => ({ ticket: 't-skew', expiresAtMs: Date.now() - 60_000 }),
      signal: controller.signal,
      onStatus,
      onFrame: () => undefined,
      onOpen: () => undefined,
    })

    await vi.waitFor(() => expect(sockets).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(sockets[0]!.close).not.toHaveBeenCalled()

    sockets[0]!.onopen?.()
    expect(onStatus).toHaveBeenCalledWith('connected')
    const initialSends = sockets[0]!.send.mock.calls.length

    // Advance beyond stale ping deadline while sleeping, then wake healthy socket
    await vi.advanceTimersByTimeAsync(16_000)
    wakeNativeConnection()
    expect(sockets[0]!.close).not.toHaveBeenCalled()
    expect(sockets[0]!.send.mock.calls.length).toBeGreaterThan(initialSends)
    const lastSent = JSON.parse(sockets[0]!.send.mock.calls.at(-1)![0] as string) as { type: string; sentAtMs?: number }
    expect(lastSent.type).toBe('ping')

    // Respond with pong within 8s -> socket stays alive indefinitely
    sockets[0]!.onmessage?.({ data: JSON.stringify({ version: 2, kind: 'ephemeral', type: 'pong', sentAtMs: lastSent.sentAtMs }) } as MessageEvent)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(sockets[0]!.close).not.toHaveBeenCalled()

    // Now wake again without pong -> 8s wake probe triggers retry
    wakeNativeConnection()
    await vi.advanceTimersByTimeAsync(8_100)
    expect(sockets[0]!.close).toHaveBeenCalledOnce()
    controller.abort()
  })
})
