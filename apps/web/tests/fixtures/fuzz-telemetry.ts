import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { redactSensitiveText, redactUrlQuery } from '../../../../tools/hachimi-ctl/src/fuzz-trace.ts'
import type { FuzzHardError, FuzzTraceAction } from '../../../../tools/hachimi-ctl/src/fuzz-trace.ts'

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type TableHeaderIssue = {
  index: number
  text: string
  overflowLeft: boolean
  overflowRight: boolean
  cellClipped: boolean
}

export type TableHeaderGeometry = {
  ok: boolean
  found: boolean
  docOverflow: number
  adjacentHeaderOverlap: boolean
  nestedClipped: boolean
  cellCount: number
  headerIssues: TableHeaderIssue[]
}

export type ScrollStabilityReport = {
  ok: boolean
  targetFound: boolean
  sampleCount: number
  backwardJumps: number
  oscillations: number
  maxBackwardJumpPx: number
  maxScrollHeight: number
}

export type CjkLeakFinding = {
  selector: string
  text: string
  attr?: string
}

export type CjkLeakScanReport = {
  ok: boolean
  leaks: CjkLeakFinding[]
}

export type FuzzTelemetryOptions = {
  expectedErrorPatterns?: RegExp[]
  expectedStatusPredicates?: Array<(url: string, status: number) => boolean>
}

type DomRecordedAction = {
  atMs: number
  kind: 'click' | 'fill' | 'press' | 'select'
  target: string
  value?: string
}

const DEFAULT_IGNORED_CONSOLE = [
  /Failed to load resource: the server responded with a status of 503/u,
]

export async function attachFuzzTelemetry(page: Page, options: FuzzTelemetryOptions = {}) {
  const hardErrors: FuzzHardError[] = []
  const manualActions: FuzzTraceAction[] = []
  const expectedErrorPatterns: RegExp[] = [...DEFAULT_IGNORED_CONSOLE, ...(options.expectedErrorPatterns ?? [])]
  const expectedStatusPredicates: Array<(url: string, status: number) => boolean> = [...(options.expectedStatusPredicates ?? [])]
  let seq = 1

  await page.addInitScript(() => {
    const win = window as unknown as {
      __hachimiFuzzDomActions?: DomRecordedAction[]
      __hachimiFuzzInstalled?: boolean
    }
    if (win.__hachimiFuzzInstalled) return
    win.__hachimiFuzzInstalled = true
    win.__hachimiFuzzDomActions = []

    const describeEl = (el: Element | null): string => {
      if (!el) return 'unknown'
      const role = el.getAttribute('role')
      const aria = el.getAttribute('aria-label')
      const tag = el.tagName.toLowerCase()
      if (aria) return `${tag}[aria-label=${JSON.stringify(aria.slice(0, 60))}]`
      if (role) return `${tag}[role=${role}]`
      const id = el.getAttribute('id')
      if (id) return `${tag}#${id}`
      const text = (el.textContent ?? '').trim().replace(/\s+/gu, ' ').slice(0, 40)
      return text ? `${tag}:${text}` : tag
    }

    const pushAction = (entry: DomRecordedAction) => {
      const list = win.__hachimiFuzzDomActions ?? []
      const prev = list.at(-1)
      if (prev && prev.kind === entry.kind && prev.target === entry.target && Math.abs(entry.atMs - prev.atMs) < 120) {
        return
      }
      list.push(entry)
      if (list.length > 300) list.splice(0, list.length - 300)
      win.__hachimiFuzzDomActions = list
    }

    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element
        ? event.target.closest('button, a, [role="button"], [role="option"], [role="switch"], input, select') ?? event.target
        : null
      pushAction({ atMs: Date.now(), kind: 'click', target: describeEl(target) })
    }, { capture: true, passive: true })

    document.addEventListener('change', (event) => {
      const target = event.target
      if (target instanceof HTMLSelectElement) {
        pushAction({ atMs: Date.now(), kind: 'select', target: describeEl(target), value: target.value })
      } else if (target instanceof HTMLInputElement && target.type !== 'password') {
        const label = target.getAttribute('aria-label') ?? ''
        const sensitive = /pair|配对|key|密钥|token|secret|password|密码/iu.test(label + ' ' + (target.name ?? ''))
        pushAction({
          atMs: Date.now(),
          kind: 'fill',
          target: describeEl(target),
          value: sensitive ? '[REDACTED]' : target.value.slice(0, 80),
        })
      }
    }, { capture: true, passive: true })

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return
      const target = event.target instanceof Element ? event.target : null
      pushAction({ atMs: Date.now(), kind: 'press', target: describeEl(target), value: event.key })
    }, { capture: true, passive: true })
  })

  page.on('pageerror', (error) => {
    const raw = error.message || String(error)
    if (expectedErrorPatterns.some((pattern) => pattern.test(raw))) return
    hardErrors.push({ atMs: Date.now(), source: 'pageerror', message: redactSensitiveText(redactUrlQuery(raw)) })
  })

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return
    const raw = msg.text()
    if (expectedErrorPatterns.some((pattern) => pattern.test(raw))) return
    hardErrors.push({ atMs: Date.now(), source: 'console', message: redactSensitiveText(redactUrlQuery(raw)) })
  })

  page.on('response', (response) => {
    const status = response.status()
    if (status < 400) return
    const url = response.url()
    if (expectedStatusPredicates.some((fn) => fn(url, status))) return
    if (status >= 500) {
      const safePath = redactUrlQuery(new URL(url).pathname)
      hardErrors.push({
        atMs: Date.now(),
        source: 'response',
        status,
        path: safePath,
        message: redactSensitiveText(`HTTP ${status} ${safePath}`),
      })
    }
  })

  function recordAction(action: Omit<FuzzTraceAction, 'seq' | 'atMs'> & { atMs?: number }) {
    manualActions.push({
      seq: seq++,
      atMs: action.atMs ?? Date.now(),
      ...action,
    })
  }

  async function drainActions(): Promise<FuzzTraceAction[]> {
    const domActions = await page.evaluate(() => {
      const win = window as unknown as { __hachimiFuzzDomActions?: DomRecordedAction[] }
      const captured = win.__hachimiFuzzDomActions ?? []
      win.__hachimiFuzzDomActions = []
      return captured
    }).catch(() => [] as DomRecordedAction[])

    const combined: FuzzTraceAction[] = [
      ...manualActions,
      ...domActions.map((entry) => ({
        seq: seq++,
        atMs: entry.atMs,
        kind: entry.kind,
        target: entry.target,
        value: entry.value,
      })),
    ]
    combined.sort((a, b) => a.atMs - b.atMs || a.seq - b.seq)
    return combined.map((item, idx) => ({ ...item, seq: idx + 1 }))
  }

  return {
    recordAction,
    allowExpectedError(pattern: RegExp) {
      expectedErrorPatterns.push(pattern)
    },
    allowExpectedStatus(predicate: (url: string, status: number) => boolean) {
      expectedStatusPredicates.push(predicate)
    },
    hardErrors: () => [...hardErrors],
    clearHardErrors: () => { hardErrors.length = 0 },
    drainActions,
  }
}

export async function measureTableHeaderGeometry(page: Page, tableSelector = '.dot-markdown-table-wrap'): Promise<TableHeaderGeometry> {
  return page.evaluate((selector) => {
    const docOverflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth)
    const wraps = Array.from(document.querySelectorAll(selector))
    const wrap = wraps.at(-1) as HTMLElement | undefined
    if (!wrap) {
      return {
        ok: false,
        found: false,
        docOverflow,
        adjacentHeaderOverlap: false,
        nestedClipped: false,
        cellCount: 0,
        headerIssues: [],
      }
    }
    const headers = Array.from(wrap.querySelectorAll('thead th')) as HTMLTableCellElement[]
    const rects = headers.map((th) => th.getBoundingClientRect())
    const headerIssues: TableHeaderIssue[] = []

    for (let i = 0; i < headers.length; i += 1) {
      const th = headers[i]!
      const cellRect = rects[i]!
      const walker = document.createTreeWalker(th, NodeFilter.SHOW_TEXT)
      let overflowLeft = false
      let overflowRight = false
      let node: Node | null = walker.nextNode()
      while (node) {
        if ((node.textContent ?? '').trim().length > 0) {
          const range = document.createRange()
          range.selectNodeContents(node)
          for (const textRect of Array.from(range.getClientRects())) {
            if (textRect.width <= 0 || textRect.height <= 0) continue
            if (textRect.left < cellRect.left - 1.5) overflowLeft = true
            if (textRect.right > cellRect.right + 1.5) overflowRight = true
          }
        }
        node = walker.nextNode()
      }
      const cellClipped = th.scrollWidth > th.clientWidth + 2
      if (overflowLeft || overflowRight || cellClipped) {
        headerIssues.push({
          index: i,
          text: (th.textContent ?? '').trim().slice(0, 40),
          overflowLeft,
          overflowRight,
          cellClipped,
        })
      }
    }

    let adjacentHeaderOverlap = false
    for (let i = 0; i < rects.length - 1; i += 1) {
      if (rects[i]!.right > rects[i + 1]!.left + 1.5) adjacentHeaderOverlap = true
    }

    const shell = (wrap.closest('.dot-markdown-table-shell') as HTMLElement | null) ?? wrap
    const shellRect = shell.getBoundingClientRect()
    let nestedClipped = false
    for (let parent = shell.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.overflowX === 'hidden' || style.overflowX === 'clip') {
        const pRect = parent.getBoundingClientRect()
        if (shellRect.right > pRect.right + 2 || shellRect.left < pRect.left - 2) {
          nestedClipped = true
          break
        }
      }
    }

    return {
      ok: docOverflow === 0 && !adjacentHeaderOverlap && !nestedClipped && headerIssues.length === 0 && headers.length > 0,
      found: true,
      docOverflow,
      adjacentHeaderOverlap,
      nestedClipped,
      cellCount: headers.length,
      headerIssues,
    }
  }, tableSelector)
}

export async function startScrollSampler(page: Page, scrollContainerSelector = '.dot-scroll') {
  await page.evaluate((selector) => {
    const win = window as unknown as {
      __hachimiScrollSampler?: {
        stop: boolean
        rafId: number
        targetFound: boolean
        samples: Array<{ top: number; height: number; client: number }>
      }
    }
    if (win.__hachimiScrollSampler) {
      win.__hachimiScrollSampler.stop = true
      cancelAnimationFrame(win.__hachimiScrollSampler.rafId)
    }
    const state = {
      stop: false,
      rafId: 0,
      targetFound: false,
      samples: [] as Array<{ top: number; height: number; client: number }>,
    }
    const findContainer = (): HTMLElement | null => {
      const direct = document.querySelector(selector) as HTMLElement | null
      if (direct) return direct
      const list = document.querySelector('[role="list"][aria-label="消息"], [role="list"][aria-label="Messages"]')
      let cur = list?.parentElement ?? null
      while (cur && cur !== document.body) {
        const style = getComputedStyle(cur)
        if (style.overflowY === 'auto' || style.overflowY === 'scroll') return cur
        cur = cur.parentElement
      }
      return null
    }
    const tick = () => {
      if (state.stop) return
      const el = findContainer()
      if (el) {
        state.targetFound = true
        state.samples.push({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight })
        if (state.samples.length > 600) state.samples.shift()
      }
      state.rafId = requestAnimationFrame(tick)
    }
    state.rafId = requestAnimationFrame(tick)
    win.__hachimiScrollSampler = state
  }, scrollContainerSelector)
}

export async function stopScrollSampler(page: Page): Promise<ScrollStabilityReport> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __hachimiScrollSampler?: {
        stop: boolean
        rafId: number
        targetFound: boolean
        samples: Array<{ top: number; height: number; client: number }>
      }
    }
    const sampler = win.__hachimiScrollSampler
    if (!sampler) {
      return { ok: false, targetFound: false, sampleCount: 0, backwardJumps: 0, oscillations: 0, maxBackwardJumpPx: 0, maxScrollHeight: 0 }
    }
    sampler.stop = true
    cancelAnimationFrame(sampler.rafId)
    const { samples, targetFound } = sampler
    delete win.__hachimiScrollSampler

    let backwardJumps = 0
    let oscillations = 0
    let maxBackwardJumpPx = 0
    let maxScrollHeight = samples[0]?.height ?? 0
    let lastDirection: -1 | 0 | 1 = 0
    for (let i = 1; i < samples.length; i += 1) {
      const prev = samples[i - 1]!
      const curr = samples[i]!
      if (curr.height > maxScrollHeight) maxScrollHeight = curr.height
      if (Math.abs(curr.client - prev.client) > 20) {
        lastDirection = 0
        continue
      }
      const deltaTop = curr.top - prev.top
      const grew = curr.height >= prev.height - 2
      if (grew && deltaTop < -24) {
        backwardJumps += 1
        maxBackwardJumpPx = Math.max(maxBackwardJumpPx, -deltaTop)
        if (lastDirection === 1) oscillations += 1
        lastDirection = -1
      } else if (deltaTop > 24) {
        if (lastDirection === -1) oscillations += 1
        lastDirection = 1
      }
    }
    return {
      ok: targetFound && samples.length > 0 && oscillations === 0 && maxBackwardJumpPx <= 80,
      targetFound,
      sampleCount: samples.length,
      backwardJumps,
      oscillations,
      maxBackwardJumpPx,
      maxScrollHeight,
    }
  })
}

export async function measureScrollStability(page: Page, scrollContainerSelector = '.dot-scroll'): Promise<ScrollStabilityReport> {
  await startScrollSampler(page, scrollContainerSelector)
  await page.evaluate(() => new Promise<void>((resolve) => {
    let remaining = 8
    const step = () => {
      remaining -= 1
      if (remaining <= 0) resolve()
      else requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }))
  return stopScrollSampler(page)
}

export async function scanEnglishUiChromeCjkLeaks(
  page: Page,
  excludeSelectors: string[] = [],
): Promise<CjkLeakScanReport> {
  return page.evaluate((extraExcludes) => {
    const cjkPattern = /[\u3400-\u9FFF\uF900-\uFAFF]/u
    // Exclude ONLY user/model prose containers (NOT .thread-bubble itself!) so localized chrome
    // inside bubbles (reminder headers, check-in controls, choice cards, attachment errors) IS scanned.
    const defaultExcludes = [
      '.dot-markdown',
      'article[data-variant="user"] .thread-bubble > p',
      'article[data-kind="scheduled_reminder"] section > p',
      '.thread-auto-reply > p',
      '.thread-auto-reply-reason',
      '.thread-checkin-source > span.truncate',
      '.thread-quote > span.truncate',
      '.approval-card > div:first-child > span.truncate',
      'option[value="zh-CN"]',
      'script',
      'style',
      'noscript',
      'iframe',
    ]
    const allExcludes = [...defaultExcludes, ...extraExcludes]
    const isExcluded = (el: Element): boolean => allExcludes.some((sel) => {
      try {
        return el.matches(sel) || el.closest(sel) !== null
      } catch {
        return false
      }
    })
    const isVisible = (el: Element): boolean => {
      if (!(el instanceof HTMLElement)) return true
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false
      if (el.hidden) return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0 || rect.height > 0 || el.tagName === 'OPTION'
    }
    const describe = (el: Element): string => {
      const tag = el.tagName.toLowerCase()
      const role = el.getAttribute('role')
      const cls = typeof el.className === 'string' ? el.className.split(/\s+/u).filter(Boolean).slice(0, 2).join('.') : ''
      return `${tag}${role ? `[role=${role}]` : ''}${cls ? '.' + cls : ''}`
    }

    const leaks: CjkLeakFinding[] = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node: Node | null = walker.nextNode()
    while (node) {
      const text = (node.textContent ?? '').trim()
      if (text && cjkPattern.test(text) && text !== '简体中文') {
        const parent = node.parentElement
        if (parent && !isExcluded(parent) && isVisible(parent)) {
          leaks.push({ selector: describe(parent), text: text.slice(0, 80) })
        }
      }
      node = walker.nextNode()
    }

    const attrNodes = Array.from(document.querySelectorAll('[aria-label], [placeholder]'))
    for (const el of attrNodes) {
      if (isExcluded(el) || !isVisible(el)) continue
      for (const attr of ['aria-label', 'placeholder'] as const) {
        const val = el.getAttribute(attr)
        if (val && cjkPattern.test(val)) {
          leaks.push({ selector: describe(el), text: val.slice(0, 80), attr })
        }
      }
    }

    return { ok: leaks.length === 0, leaks }
  }, excludeSelectors)
}

export type ReplayHandlers = {
  onCustom: (action: FuzzTraceAction) => Promise<void>
}

export async function checkNoHorizontalOverflow(
  page: Page,
  timeoutMs = 15_000,
): Promise<{ ok: boolean; scrollWidth: number; innerWidth: number }> {
  const measure = () => page.evaluate(() => new Promise<{ scrollWidth: number; innerWidth: number }>((resolve) => {
    requestAnimationFrame(() => {
      resolve({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      })
    })
  }))
  let last = await measure()
  let lastPollError: unknown = null
  try {
    await expect.poll(async () => {
      try {
        last = await measure()
        lastPollError = null
        return last.scrollWidth <= last.innerWidth
      } catch (err) {
        lastPollError = err
        throw err
      }
    }, { timeout: timeoutMs }).toBe(true)
    return { ok: true, ...last }
  } catch (err) {
    if (lastPollError !== null) throw lastPollError
    if (last.scrollWidth > last.innerWidth) return { ok: false, ...last }
    throw err
  }
}

export async function replayTraceActions(
  page: Page,
  actions: FuzzTraceAction[],
  handlers: ReplayHandlers,
): Promise<{ replayed: number }> {
  let replayed = 0
  for (const action of actions) {
    if (action.kind === 'resize') {
      if (!action.viewport) throw new Error(`Replay action #${action.seq} (resize) missing viewport`)
      await page.setViewportSize(action.viewport)
      const overflow = await checkNoHorizontalOverflow(page)
      expect(overflow.ok, `Resize to ${action.viewport.width}x${action.viewport.height} caused horizontal overflow (${overflow.scrollWidth} > ${overflow.innerWidth})`).toBe(true)
      replayed += 1
      continue
    }
    if (action.kind === 'reload') {
      await page.reload()
      replayed += 1
      continue
    }
    if (action.kind === 'custom') {
      await handlers.onCustom(action)
      replayed += 1
      continue
    }
    throw new Error(`Unsupported or unknown replay action #${action.seq}: kind=${action.kind}`)
  }
  return { replayed }
}
