import crypto from 'node:crypto'
import { z } from 'zod'
import type { DesktopScopeController } from './scope-controller.ts'
import {
  assertAllowedWorkerUrl, DesktopDaemonError, isAllowedWorkerUrl, type ScopeRecord, type TrackedTarget,
} from './scope-types.ts'

export type McpToolDefinition = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type McpToolResult = {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
  >
  isError?: boolean
}

export const allowedBrowserTools: readonly McpToolDefinition[] = [
  {
    name: 'browser_navigate',
    description: 'Navigate the current scoped browser window to a URL.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'The URL to navigate to' } },
      required: ['url'],
    },
  },
  {
    name: 'browser_navigate_back',
    description: 'Go back to the previous page in the current scoped tab.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_snapshot',
    description: 'Capture an accessibility snapshot (AI refs) of the current page.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_click',
    description: 'Click an element identified by ref from the latest browser_snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from browser_snapshot' },
        element: { type: 'string', description: 'Human-readable element description' },
        doubleClick: { type: 'boolean' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        modifiers: { type: 'array', items: { type: 'string' } },
      },
      required: ['ref'],
    },
  },
  {
    name: 'browser_type',
    description: 'Type text into an editable element identified by ref.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        element: { type: 'string' },
        text: { type: 'string' },
        submit: { type: 'boolean' },
        slowly: { type: 'boolean' },
      },
      required: ['ref', 'text'],
    },
  },
  {
    name: 'browser_fill_form',
    description: 'Fill multiple form fields identified by ref from the latest browser_snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              type: { type: 'string', enum: ['textbox', 'checkbox', 'radio', 'combobox', 'slider'] },
              ref: { type: 'string' },
              value: { type: 'string' },
            },
            required: ['ref', 'value'],
          },
        },
      },
      required: ['fields'],
    },
  },
  {
    name: 'browser_press_key',
    description: 'Press a keyboard key on the current page.',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
  },
  {
    name: 'browser_select_option',
    description: 'Select option(s) in a dropdown element identified by ref.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        element: { type: 'string' },
        values: { type: 'array', items: { type: 'string' } },
      },
      required: ['ref', 'values'],
    },
  },
  {
    name: 'browser_hover',
    description: 'Hover over an element identified by ref.',
    inputSchema: {
      type: 'object',
      properties: { ref: { type: 'string' }, element: { type: 'string' } },
      required: ['ref'],
    },
  },
  {
    name: 'browser_drag',
    description: 'Drag from startRef element to endRef element.',
    inputSchema: {
      type: 'object',
      properties: {
        startRef: { type: 'string' },
        endRef: { type: 'string' },
        startElement: { type: 'string' },
        endElement: { type: 'string' },
      },
      required: ['startRef', 'endRef'],
    },
  },
  {
    name: 'browser_wait_for',
    description: 'Wait for text to appear/disappear or wait for a short duration in seconds.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        textGone: { type: 'string' },
        time: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_take_screenshot',
    description: 'Take a PNG/JPEG screenshot of the current page or a specific element ref.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['png', 'jpeg'] },
        fullPage: { type: 'boolean' },
        ref: { type: 'string' },
        element: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_evaluate',
    description: 'Evaluate a JavaScript expression or function in the current page context.',
    inputSchema: {
      type: 'object',
      properties: {
        function: { type: 'string' },
        ref: { type: 'string' },
        element: { type: 'string' },
      },
      required: ['function'],
    },
  },
  {
    name: 'browser_tabs',
    description: 'List, create, select, or close windows/tabs strictly within this Worker scope.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'select', 'close'] },
        index: { type: 'number' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_close',
    description: 'Close the currently active page in this Worker scope.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_handle_dialog',
    description: 'Accept or dismiss a pending JavaScript dialog in this Worker scope.',
    inputSchema: {
      type: 'object',
      properties: {
        accept: { type: 'boolean' },
        promptText: { type: 'string' },
      },
      required: ['accept'],
    },
  },
  {
    name: 'browser_file_upload',
    description: 'Upload staged files into a pending file chooser in this Worker scope.',
    inputSchema: {
      type: 'object',
      properties: {
        stagedIds: { type: 'array', items: { type: 'string' } },
        paths: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'browser_console_messages',
    description: 'Return recent console messages captured in this Worker scope.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_network_requests',
    description: 'Return recent network requests captured in this Worker scope.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_resize',
    description: 'Resize the viewport of the current page.',
    inputSchema: {
      type: 'object',
      properties: { width: { type: 'number' }, height: { type: 'number' } },
      required: ['width', 'height'],
    },
  },
] as const

export const allowedBrowserToolNames = new Set(allowedBrowserTools.map((tool) => tool.name))

const navigateSchema = z.object({ url: z.string().min(1) })
const clickSchema = z.object({
  ref: z.string().min(1),
  doubleClick: z.boolean().optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  modifiers: z.array(z.enum(['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'])).optional(),
})
const typeSchema = z.object({
  ref: z.string().min(1),
  text: z.string(),
  submit: z.boolean().optional(),
  slowly: z.boolean().optional(),
})
const fillFormSchema = z.object({
  fields: z.array(z.object({
    ref: z.string().min(1),
    value: z.string(),
    type: z.enum(['textbox', 'checkbox', 'radio', 'combobox', 'slider']).optional(),
  })),
})
const pressKeySchema = z.object({ key: z.string().min(1) })
const selectOptionSchema = z.object({ ref: z.string().min(1), values: z.array(z.string()) })
const hoverSchema = z.object({ ref: z.string().min(1) })
const dragSchema = z.object({ startRef: z.string().min(1), endRef: z.string().min(1) })
const waitForSchema = z.object({
  text: z.string().optional(),
  textGone: z.string().optional(),
  time: z.number().min(0).max(30).optional(),
})
const screenshotSchema = z.object({
  type: z.enum(['png', 'jpeg']).optional(),
  fullPage: z.boolean().optional(),
  ref: z.string().optional(),
})
const evaluateSchema = z.object({ function: z.string().min(1), ref: z.string().optional() })
const tabsSchema = z.object({ action: z.enum(['list', 'new', 'select', 'close']), index: z.number().int().min(0).optional() })
const dialogSchema = z.object({ accept: z.boolean(), promptText: z.string().optional() })
const fileUploadSchema = z.object({ stagedIds: z.array(z.string()).optional(), paths: z.array(z.string()).optional() })
const resizeSchema = z.object({ width: z.number().int().min(200).max(4096), height: z.number().int().min(200).max(4096) })

function textResult(text: string, isError = false): McpToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

export type TakeoverVerifyResult = {
  alive: boolean
  changed: boolean
  url?: string
  title?: string
  snapshot?: string
}

export type DesktopToolsAdapterOptions = {
  evaluateTimeoutMs?: number
  navigateLoadSettleMs?: number
  takeoverVerifySettleMs?: number
}

export class DesktopToolsAdapter {
  private readonly controller: DesktopScopeController
  private readonly evaluateTimeoutMs: number
  private readonly navigateLoadSettleMs: number
  private readonly takeoverVerifySettleMs: number

  constructor(controller: DesktopScopeController, options: DesktopToolsAdapterOptions = {}) {
    this.controller = controller
    this.evaluateTimeoutMs = options.evaluateTimeoutMs ?? 15_000
    this.navigateLoadSettleMs = options.navigateLoadSettleMs ?? 3_000
    this.takeoverVerifySettleMs = options.takeoverVerifySettleMs ?? 1_500
  }

  listTools(): readonly McpToolDefinition[] {
    return allowedBrowserTools
  }

  private locatorFor(scope: ScopeRecord, target: TrackedTarget, ref: string) {
    const snap = target.lastSnapshot
    if (!snap) {
      throw new DesktopDaemonError(
        'stale_ref',
        409,
        'No active browser_snapshot for this page; call browser_snapshot first before using element refs.',
      )
    }
    const nativeRef = snap.refs.get(ref)
    if (
      !nativeRef || target.scopeId !== scope.scopeId
      || snap.targetId !== target.targetId
      || snap.frameId !== target.mainFrameId
      || snap.loaderId !== target.loaderId
      || snap.docContextId !== target.docContextId
      || snap.docEpoch !== target.docEpoch
      || snap.takeoverGen !== this.controller.getEffectiveTakeoverGen(scope.scopeId)
    ) {
      throw new DesktopDaemonError(
        'stale_ref',
        409,
        'Page state, document context, or human takeover changed since last browser_snapshot; call browser_snapshot again.',
      )
    }
    return target.page.getByRef(nativeRef)
  }

  private async assertWorkerTargetUrl(target: TrackedTarget): Promise<void> {
    const scope = this.controller.getScope(target.scopeId)
    if (scope?.kind === 'main') return
    const currentUrl = target.page.url()
    const policy = this.controller.getSecurityPolicy()
    if (isAllowedWorkerUrl(currentUrl, policy)) return
    let localPortError: DesktopDaemonError | undefined
    try {
      assertAllowedWorkerUrl(currentUrl, policy)
    } catch (error) {
      if (error instanceof DesktopDaemonError && error.code === 'forbidden_local_port') {
        localPortError = error
      }
    }
    let scheme = 'unknown'
    try {
      scheme = new URL(currentUrl).protocol
    } catch {
      // Keep generic label so raw invalid/data URLs are never echoed back.
    }
    target.lastSnapshot = null
    await target.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 5_000 }).catch(() => undefined)
    if (localPortError) throw localPortError
    throw new DesktopDaemonError(
      'forbidden_url_scheme',
      403,
      `URL scheme "${scheme}" is not allowed in worker scope`,
    )
  }

  private abortErrorFor(signal: AbortSignal): DesktopDaemonError {
    if (signal.reason instanceof DesktopDaemonError) return signal.reason
    if (this.controller.isFenced()) {
      return new DesktopDaemonError('desktop_fenced_for_human_takeover', 423, undefined, true)
    }
    return new DesktopDaemonError('request_aborted', 499, undefined, true)
  }

  private abortableSleep(ms: number, opSignal: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    if (opSignal.aborted) return Promise.reject(this.abortErrorFor(opSignal))
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer)
        reject(this.abortErrorFor(opSignal))
      }
      const timer = setTimeout(() => {
        opSignal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      opSignal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async raceWithAbort<T>(promise: Promise<T>, opSignal: AbortSignal): Promise<T> {
    if (opSignal.aborted) {
      promise.catch(() => undefined)
      throw this.abortErrorFor(opSignal)
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        promise.catch(() => undefined)
        reject(this.abortErrorFor(opSignal))
      }
      opSignal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          if (settled) return
          settled = true
          opSignal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          opSignal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  private async navigate(target: TrackedTarget, signal: AbortSignal, run: () => Promise<unknown>) {
    signal.throwIfAborted()
    let stopped: Promise<unknown> | undefined
    const stop = () => { stopped = target.cdp.send('Page.stopLoading').catch(() => undefined) }
    signal.addEventListener('abort', stop, { once: true })
    try {
      await run()
    } finally {
      signal.removeEventListener('abort', stop)
      await stopped
      if (signal.aborted) throw this.abortErrorFor(signal)
    }
  }

  private async runBoundedEvaluate<T>(
    target: TrackedTarget,
    opSignal: AbortSignal,
    run: () => Promise<T>,
  ): Promise<T> {
    if (opSignal.aborted) {
      throw this.abortErrorFor(opSignal)
    }
    const evalPromise = run()
    // Ensure a late rejection after Runtime.terminateExecution never triggers an unhandled rejection.
    evalPromise.catch(() => undefined)

    const terminateExecution = async () => {
      await Promise.race([
        target.cdp.send('Runtime.terminateExecution').catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
      ])
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timer)
        opSignal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        void terminateExecution().finally(() => {
          reject(this.abortErrorFor(opSignal))
        })
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        void terminateExecution().finally(() => {
          reject(new DesktopDaemonError(
            'evaluate_timeout',
            504,
            `browser_evaluate timed out after ${this.evaluateTimeoutMs}ms`,
            true,
          ))
        })
      }, this.evaluateTimeoutMs)

      opSignal.addEventListener('abort', onAbort, { once: true })
      evalPromise.then(
        (value) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(value)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        },
      )
    })
  }

  private isNavigationContextError(error: unknown): boolean {
    return error instanceof Error
      && /Execution context was destroyed|Cannot find context with specified id|Frame was detached/iu.test(error.message)
  }

  private async settlePageLoad(target: TrackedTarget, opSignal: AbortSignal, budgetMs: number): Promise<void> {
    if (budgetMs <= 0 || typeof target.page.waitForLoadState !== 'function') return
    const deadline = Date.now() + budgetMs
    for (let round = 0; round < 2; round += 1) {
      const beforeEpoch = target.docEpoch
      const beforeLoader = target.loaderId
      if (round > 0) {
        const dclRemaining = deadline - Date.now()
        if (dclRemaining <= 0) return
        await this.raceWithAbort(
          target.page.waitForLoadState('domcontentloaded', { timeout: dclRemaining }).catch(() => undefined),
          opSignal,
        )
      }
      const loadRemaining = deadline - Date.now()
      if (loadRemaining <= 0) return
      await this.raceWithAbort(
        target.page.waitForLoadState('load', { timeout: loadRemaining }).catch(() => undefined),
        opSignal,
      )
      if (target.docEpoch === beforeEpoch && target.loaderId === beforeLoader) {
        return
      }
    }
  }

  private async capturePageSummary(target: TrackedTarget): Promise<string> {
    await this.assertWorkerTargetUrl(target)
    const title = await target.page.title().catch(() => '')
    const url = target.page.url()
    return `Page URL: ${url}\nPage Title: ${title}`
  }

  private async captureSnapshot(target: TrackedTarget, signal: AbortSignal): Promise<string> {
    await this.assertWorkerTargetUrl(target)
    const attemptCapture = async () => {
      const refs = new Map<string, string>()
      const snapshot = {
        refs,
        targetId: target.targetId,
        frameId: target.mainFrameId,
        loaderId: target.loaderId,
        docContextId: target.docContextId,
        snapshotGen: ++target.snapshotGen,
        takeoverGen: this.controller.getEffectiveTakeoverGen(target.scopeId),
        docEpoch: target.docEpoch,
      }
      target.lastSnapshot = snapshot
      const rawAria = await this.raceWithAbort(target.page.ariaSnapshot({ mode: 'ai' }), signal)
      return { refs, snapshot, rawAria }
    }

    let captured: Awaited<ReturnType<typeof attemptCapture>>
    try {
      captured = await attemptCapture()
    } catch (error) {
      if (!this.isNavigationContextError(error) || signal.aborted) {
        throw error
      }
      await this.settlePageLoad(target, signal, Math.min(this.takeoverVerifySettleMs, 1_500))
      await this.assertWorkerTargetUrl(target)
      captured = await attemptCapture()
    }

    const { refs, snapshot, rawAria } = captured
    const ariaHash = crypto
      .createHash('sha256')
      .update(rawAria.replace(/\[ref=[\w-]+\]/gu, ''))
      .digest('hex')
    const aria = rawAria.replace(/\[ref=([\w-]+)\]/gu, (_match, native: string) => {
      const ref = target.targetId + '.' + snapshot.snapshotGen + '.' + native
      refs.set(ref, native)
      return '[ref=' + ref + ']'
    })
    if (signal.aborted) throw this.abortErrorFor(signal)
    await this.assertWorkerTargetUrl(target)
    const title = typeof target.page.title === 'function'
      ? await target.page.title().catch(() => '')
      : ''
    const url = target.page.url()
    target.lastObservedPage = {
      url,
      title,
      ariaHash,
      docEpoch: snapshot.docEpoch,
      loaderId: snapshot.loaderId,
      frameId: snapshot.frameId,
      takeoverGen: snapshot.takeoverGen,
    }
    const docKey = `${snapshot.docEpoch}:${snapshot.loaderId}:${url}:${title}`
    if (target.lastTakeoverAriaRejectKey && target.lastTakeoverAriaRejectKey !== docKey) {
      target.lastTakeoverAriaRejectKey = null
    }
    return `Page URL: ${url}\nPage Title: ${title}\nSnapshot:\n\`\`\`yaml\n${aria}\n\`\`\``
  }

  private orderedScopeTargets(scope: ScopeRecord): TrackedTarget[] {
    const list: TrackedTarget[] = []
    for (const id of scope.targetIds) {
      const target = this.controller.getTarget(id)
      if (target && !target.page.isClosed()) list.push(target)
    }
    list.sort((a, b) => a.createdAtMs - b.createdAtMs)
    return list
  }

  async callTool(params: {
    scopeId: string
    grantGen: number
    name: string
    args: Record<string, unknown> | undefined
    signal: AbortSignal
  }): Promise<McpToolResult> {
    if (!allowedBrowserToolNames.has(params.name)) {
      throw new DesktopDaemonError('tool_not_allowed', 403, `Tool ${params.name} is not allowed`)
    }

    return this.controller.runInScope(params.scopeId, params.grantGen, params.signal, async (scope, opSignal) => {
      const rawArgs = params.args ?? {}
      const snapshot = async (target: TrackedTarget) => {
        if (opSignal.aborted) throw this.abortErrorFor(opSignal)
        return this.captureSnapshot(target, opSignal)
      }

      if (params.name === 'browser_tabs') {
        const input = tabsSchema.parse(rawArgs)
        const list = this.orderedScopeTargets(scope)
        if (input.action === 'list') {
          const lines = await Promise.all(list.map(async (t, idx) => {
            const marker = t.targetId === scope.activeTargetId ? ' (current)' : ''
            if (scope.kind === 'worker' && !isAllowedWorkerUrl(t.page.url(), this.controller.getSecurityPolicy())) {
              await t.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 5_000 }).catch(() => undefined)
              return `${idx}: [] (about:blank)${marker}`
            }
            const title = await t.page.title().catch(() => '')
            return `${idx}: [${title}] (${t.page.url()})${marker}`
          }))
          return textResult(lines.length ? lines.join('\n') : 'No open tabs in this scope.')
        }
        if (input.action === 'new') {
          const created = await this.controller.createWorkerWindow(scope)
          return textResult(`Opened new scoped window.\n${await this.capturePageSummary(created)}`)
        }
        if (input.action === 'select') {
          const chosen = input.index !== undefined ? list[input.index] : undefined
          if (!chosen) return textResult(`Invalid tab index: ${String(input.index)}`, true)
          scope.activeTargetId = chosen.targetId
          scope.laneRevision += 1
          return textResult(`Selected tab ${input.index}.\n${await this.capturePageSummary(chosen)}`)
        }
        // close
        const victim = input.index !== undefined
          ? list[input.index]
          : (scope.activeTargetId ? this.controller.getTarget(scope.activeTargetId) : list[0])
        if (!victim) return textResult('No tab to close.', true)
        await this.controller.verifyTargetWindow(scope, victim, params.grantGen)
        await victim.page.close()
        return textResult('Closed tab.')
      }

      if (params.name === 'browser_console_messages') {
        const lines = scope.consoleMessages.map((m) => `[${m.type}] ${m.text}`)
        return textResult(lines.length ? lines.join('\n') : 'No console messages.')
      }

      if (params.name === 'browser_network_requests') {
        const lines = scope.networkRequests.map((r) => `[${r.status ?? 'pending'}] ${r.method} ${r.url} (${r.resourceType})`)
        return textResult(lines.length ? lines.join('\n') : 'No network requests.')
      }

      if (params.name === 'browser_handle_dialog') {
        const input = dialogSchema.parse(rawArgs)
        const dialog = scope.pendingDialogs.shift()
        if (!dialog) return textResult('No pending dialog.', true)
        if (input.accept) await dialog.accept(input.promptText)
        else await dialog.dismiss()
        if (scope.pendingDialogs.length === 0) scope.needsAttention = false
        return textResult(`Dialog ${input.accept ? 'accepted' : 'dismissed'}.`)
      }

      if (params.name === 'browser_file_upload') {
        const input = fileUploadSchema.parse(rawArgs)
        const chooser = scope.pendingFileChooser
        if (!chooser) return textResult('No active file chooser. Click the upload trigger first.', true)
        const handles = input.stagedIds ?? input.paths ?? []
        const payloads = await Promise.all(handles.map(handle => this.controller.files.consumeUpload(handle, params.scopeId, params.grantGen)))
        this.controller.assertScopeGrant(params.scopeId, params.grantGen)
        scope.pendingFileChooser = null
        await chooser.setFiles(payloads)
        return textResult(`Attached ${payloads.length} file(s) to file chooser.`)
      }

      const target = await this.controller.ensureWorkerWindow(scope)
      await this.controller.verifyTargetWindow(scope, target, params.grantGen)
      if (opSignal.aborted) throw this.abortErrorFor(opSignal)

      if (params.name === 'browser_navigate') {
        const input = navigateSchema.parse(rawArgs)
        assertAllowedWorkerUrl(input.url, this.controller.getSecurityPolicy())
        await this.navigate(target, opSignal, () => target.page.goto(input.url, { waitUntil: 'domcontentloaded', timeout: 30_000 }))
        await this.settlePageLoad(target, opSignal, this.navigateLoadSettleMs)
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_close') {
        await target.page.close()
        return textResult('Closed current page.')
      }

      await this.assertWorkerTargetUrl(target)

      if (params.name === 'browser_navigate_back') {
        await this.navigate(target, opSignal, () => target.page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => null))
        await this.settlePageLoad(target, opSignal, this.navigateLoadSettleMs)
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_snapshot') {
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_click') {
        const input = clickSchema.parse(rawArgs)
        const locator = this.locatorFor(scope, target, input.ref)
        if (input.doubleClick) {
          await locator.dblclick({ button: input.button, modifiers: input.modifiers, timeout: 4_000 })
        } else {
          await locator.click({ button: input.button, modifiers: input.modifiers, timeout: 4_000 })
        }
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_type') {
        const input = typeSchema.parse(rawArgs)
        const locator = this.locatorFor(scope, target, input.ref)
        if (input.slowly) {
          await locator.pressSequentially(input.text, { timeout: 4_000 })
        } else {
          await locator.fill(input.text, { timeout: 4_000 })
        }
        if (opSignal.aborted) throw this.abortErrorFor(opSignal)
        if (input.submit) {
          await locator.press('Enter', { timeout: 4_000 })
        }
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_fill_form') {
        const input = fillFormSchema.parse(rawArgs)
        for (const field of input.fields) {
          if (opSignal.aborted) throw this.abortErrorFor(opSignal)
          const locator = this.locatorFor(scope, target, field.ref)
          if (field.type === 'checkbox' || field.type === 'radio') {
            if (field.value === 'true' || field.value === '1') await locator.check({ timeout: 4_000 })
            else await locator.uncheck({ timeout: 4_000 })
          } else if (field.type === 'combobox') {
            await locator.selectOption(field.value, { timeout: 4_000 })
          } else {
            await locator.fill(field.value, { timeout: 4_000 })
          }
        }
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_press_key') {
        const input = pressKeySchema.parse(rawArgs)
        await target.page.keyboard.press(input.key)
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_select_option') {
        const input = selectOptionSchema.parse(rawArgs)
        await this.locatorFor(scope, target, input.ref).selectOption(input.values, { timeout: 4_000 })
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_hover') {
        const input = hoverSchema.parse(rawArgs)
        await this.locatorFor(scope, target, input.ref).hover({ timeout: 4_000 })
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_drag') {
        const input = dragSchema.parse(rawArgs)
        await this.locatorFor(scope, target, input.startRef).dragTo(this.locatorFor(scope, target, input.endRef), { timeout: 4_000 })
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_wait_for') {
        const input = waitForSchema.parse(rawArgs)
        if (input.text) {
          await this.raceWithAbort(
            target.page.getByText(input.text).first().waitFor({ state: 'visible', timeout: 25_000 }),
            opSignal,
          )
        }
        if (input.textGone) {
          await this.raceWithAbort(
            target.page.getByText(input.textGone).first().waitFor({ state: 'hidden', timeout: 25_000 }),
            opSignal,
          )
        }
        if (input.time) {
          await this.abortableSleep(Math.round(input.time * 1000), opSignal)
        }
        return textResult(await snapshot(target))
      }

      if (params.name === 'browser_take_screenshot') {
        const input = screenshotSchema.parse(rawArgs)
        const format = input.type ?? 'png'
        let buf: Buffer
        if (input.ref) {
          buf = await this.locatorFor(scope, target, input.ref).screenshot({ type: format, timeout: 15_000 })
        } else {
          buf = await target.page.screenshot({ type: format, fullPage: input.fullPage ?? false, timeout: 15_000 })
        }
        return {
          content: [
            { type: 'image', data: buf.toString('base64'), mimeType: format === 'jpeg' ? 'image/jpeg' : 'image/png' },
          ],
        }
      }

      if (params.name === 'browser_evaluate') {
        const input = evaluateSchema.parse(rawArgs)
        const result = await (async () => {
          if (input.ref) {
            const handle = await this.raceWithAbort(
              this.locatorFor(scope, target, input.ref).elementHandle({ timeout: this.evaluateTimeoutMs }),
              opSignal,
            )
            if (!handle) {
              throw new DesktopDaemonError('element_not_found', 404, `Element ref ${input.ref} not found`)
            }
            try {
              if (opSignal.aborted) throw this.abortErrorFor(opSignal)
              return await this.runBoundedEvaluate(target, opSignal, () =>
                handle.evaluate((element, source) => {
                  const fn = (0, eval)(`(${source})`) as (node: Element) => unknown
                  return fn(element as Element)
                }, input.function))
            } finally {
              await handle.dispose().catch(() => undefined)
            }
          }
          return this.runBoundedEvaluate(target, opSignal, () =>
            target.page.evaluate((src: string) => {
              const evaluated = (0, eval)(`(${src})`)
              return typeof evaluated === 'function' ? evaluated() : evaluated
            }, input.function))
        })()
        return textResult(`### Result\n${JSON.stringify(result ?? null)}`)
      }

      if (params.name === 'browser_resize') {
        const input = resizeSchema.parse(rawArgs)
        await target.page.setViewportSize({ width: input.width, height: input.height })
        return textResult(`Resized viewport to ${input.width}x${input.height}.`)
      }

      throw new DesktopDaemonError('tool_not_implemented', 400, `Unsupported tool ${params.name}`)
    })
  }

  async verifyTakeoverState(params: {
    scopeId: string
    grantGen: number
    signal?: AbortSignal
  }): Promise<TakeoverVerifyResult> {
    return this.controller.runInScope(
      params.scopeId,
      params.grantGen,
      params.signal ?? new AbortController().signal,
      async (scope, opSignal) => {
        const activeCandidate = scope.activeTargetId ? this.controller.getTarget(scope.activeTargetId) : undefined
        const target = (activeCandidate && !activeCandidate.page.isClosed() ? activeCandidate : undefined)
          ?? this.orderedScopeTargets(scope).at(-1)
        if (!target) {
          return { alive: false, changed: false }
        }
        if (typeof target.page.ariaSnapshot !== 'function') {
          if (target.scopeId !== scope.scopeId || !scope.targetIds.has(target.targetId)) {
            return { alive: false, changed: false }
          }
          const url = typeof target.page.url === 'function' ? target.page.url() : ''
          const title = typeof target.page.title === 'function'
            ? await target.page.title().catch(() => '')
            : ''
          return { alive: true, changed: false, url, title }
        }
        await this.controller.verifyTargetWindow(scope, target, params.grantGen)
        const prev = target.lastObservedPage ?? null
        await this.settlePageLoad(target, opSignal, this.takeoverVerifySettleMs)
        const snapshot = await this.captureSnapshot(target, opSignal)
        const curr = target.lastObservedPage ?? null
        const docChanged = !prev
          || !curr
          || prev.docEpoch !== curr.docEpoch
          || prev.loaderId !== curr.loaderId
          || prev.frameId !== curr.frameId
          || prev.url !== curr.url
          || prev.title !== curr.title
        const ariaChanged = Boolean(prev && curr && !docChanged && prev.ariaHash !== curr.ariaHash)
        if (docChanged) {
          target.lastTakeoverAriaRejectKey = null
          return {
            alive: true,
            changed: true,
            url: curr?.url ?? target.page.url(),
            title: curr?.title ?? '',
            snapshot,
          }
        }
        if (ariaChanged) {
          const docKey = `${curr!.docEpoch}:${curr!.loaderId}:${curr!.url}:${curr!.title}`
          if (target.lastTakeoverAriaRejectKey !== docKey) {
            target.lastTakeoverAriaRejectKey = docKey
            return {
              alive: true,
              changed: true,
              url: curr!.url,
              title: curr!.title,
              snapshot,
            }
          }
          return {
            alive: true,
            changed: false,
            url: curr!.url,
            title: curr!.title,
          }
        }
        return {
          alive: true,
          changed: false,
          url: curr?.url ?? target.page.url(),
          title: curr?.title ?? '',
        }
      },
    )
  }
}
