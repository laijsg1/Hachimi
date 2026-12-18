import type { Page } from 'playwright-core'
import {
  isSensitiveScreenState,
  sanitizeDomObservation,
} from './multimodal-sanitization.ts'
import type {
  ClippedContainerMetric,
  DomObservation,
  InteractiveElementNode,
  LayoutGeometrySnapshot,
  LocaleId,
  TableHeaderContainmentMetric,
  ThemeId,
} from './multimodal-types.ts'

export type BuildDomObservationOptions = {
  readonly obsId: string
  readonly theme: ThemeId
  readonly locale: LocaleId
  readonly maxElements?: number
  readonly extraSecrets?: readonly string[]
}

type RawDomEvaluationResult = {
  readonly url: string
  readonly title: string
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly dialogVisible: boolean
  readonly visibleTextSample: string
  readonly elements: readonly InteractiveElementNode[]
  readonly geometry: LayoutGeometrySnapshot
}

export async function buildDomObservation(
  page: Page,
  options: BuildDomObservationOptions,
): Promise<DomObservation> {
  const maxElements = Math.max(10, Math.min(200, options.maxElements ?? 80))

  // Wait for load completion (bounded; never uses fixed sleeps)
  await page.waitForFunction(() => document.readyState === 'complete', undefined, { timeout: 3_000 }).catch(() => undefined)

  const raw: RawDomEvaluationResult = await page.evaluate(
    async ({ obsId, limit }: { obsId: string; limit: number }): Promise<RawDomEvaluationResult> => {
      const nextFrame = () => new Promise<void>((resolveFrame) => {
        window.requestAnimationFrame(() => resolveFrame())
      })
      const initialScrollWidth = Math.max(
        document.documentElement.scrollWidth,
        document.body ? document.body.scrollWidth : 0,
      )
      await nextFrame()
      await nextFrame()

      const selector = [
        'a[href]',
        'button',
        'input',
        'textarea',
        'select',
        '[role="button"]',
        '[role="link"]',
        '[role="tab"]',
        '[role="menuitem"]',
        '[role="checkbox"]',
        '[role="switch"]',
        '[role="dialog"]',
        '[tabindex]:not([tabindex="-1"])',
      ].join(',')

      const previousMarked = document.querySelectorAll('[data-hachimi-obs-id]')
      for (const el of previousMarked) {
        el.removeAttribute('data-hachimi-obs-id')
      }

      const nodes = Array.from(document.querySelectorAll(selector))
      const elements: InteractiveElementNode[] = []
      const frameUrl = window.location.href

      for (const el of nodes) {
        if (elements.length >= limit) break
        const htmlEl = el as HTMLElement
        const rect = htmlEl.getBoundingClientRect()
        const style = window.getComputedStyle(htmlEl)
        const visible = style.display !== 'none'
          && style.visibility !== 'hidden'
          && Number(style.opacity || '1') > 0
          && rect.width > 0
          && rect.height > 0

        const tag = htmlEl.tagName.toLowerCase()
        const inputType = tag === 'input'
          ? (htmlEl.getAttribute('type') ?? 'text').toLowerCase()
          : ''
        const role = htmlEl.getAttribute('role')
          ?? (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' ? `input:${inputType}` : tag)

        const ariaLabel = htmlEl.getAttribute('aria-label') ?? ''
        const labelledBy = htmlEl.getAttribute('aria-labelledby') ?? ''
        const labelledText = labelledBy
          ? labelledBy
            .split(/\s+/u)
            .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
            .filter(Boolean)
            .join(' ')
          : ''
        const placeholder = htmlEl.getAttribute('placeholder') ?? ''
        const titleAttr = htmlEl.getAttribute('title') ?? ''
        const textContent = inputType === 'password'
          ? 'password'
          : (htmlEl.innerText || htmlEl.textContent || '').replace(/\s+/gu, ' ').trim()
        const rawName = (ariaLabel || labelledText || textContent || placeholder || titleAttr || htmlEl.id || tag).slice(0, 120)

        const disabled = Boolean(
          htmlEl.hasAttribute('disabled')
          || htmlEl.getAttribute('aria-disabled') === 'true',
        )

        const index = elements.length
        const id = `${obsId}:${index}`
        htmlEl.setAttribute('data-hachimi-obs-id', id)

        elements.push({
          id,
          obsId,
          index,
          tag,
          role,
          name: rawName,
          disabled,
          visible,
          frameUrl,
          bbox: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        })
      }

      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      const docScrollWidth = Math.max(
        document.documentElement.scrollWidth,
        document.body ? document.body.scrollWidth : 0,
      )
      const docOverflowPx = Math.max(0, Math.round(docScrollWidth - viewportWidth))
      const settled = document.readyState === 'complete' && Math.abs(docScrollWidth - initialScrollWidth) <= 1

      const clippedContainers: ClippedContainerMetric[] = []
      const candidates = Array.from(document.querySelectorAll('div, section, main, article, aside, header, nav, p, span'))
      for (const el of candidates) {
        if (clippedContainers.length >= 25) break
        const htmlEl = el as HTMLElement
        const style = window.getComputedStyle(htmlEl)
        const rect = htmlEl.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) continue

        const clipsX = style.overflowX === 'hidden' || style.overflowX === 'clip'
        const clipsY = style.overflowY === 'hidden' || style.overflowY === 'clip'
        const overflowX = clipsX ? Math.max(0, Math.round(htmlEl.scrollWidth - htmlEl.clientWidth)) : 0
        const overflowY = clipsY ? Math.max(0, Math.round(htmlEl.scrollHeight - htmlEl.clientHeight)) : 0

        if (overflowX > 4 || overflowY > 4) {
          const hint = htmlEl.getAttribute('data-testid')
            || (htmlEl.id ? `#${htmlEl.id}` : '')
            || (htmlEl.className && typeof htmlEl.className === 'string'
              ? `${htmlEl.tagName.toLowerCase()}.${htmlEl.className.trim().split(/\s+/u).slice(0, 2).join('.')}`
              : htmlEl.tagName.toLowerCase())
          clippedContainers.push({
            selectorHint: hint.slice(0, 80),
            overflowX,
            overflowY,
          })
        }
      }

      const tables: TableHeaderContainmentMetric[] = []
      const tableEls = Array.from(document.querySelectorAll('table'))
      for (let tIdx = 0; tIdx < tableEls.length; tIdx += 1) {
        const table = tableEls[tIdx]
        if (!table) continue
        const tableRect = table.getBoundingClientRect()
        const tableStyle = window.getComputedStyle(table)
        const visible = tableStyle.display !== 'none'
          && tableStyle.visibility !== 'hidden'
          && Number(tableStyle.opacity || '1') > 0
          && tableRect.width > 0
          && tableRect.height > 0

        const parent = table.parentElement
        const parentStyle = parent ? window.getComputedStyle(parent) : null
        const insideScrollWrapper = Boolean(
          parentStyle && (parentStyle.overflowX === 'auto' || parentStyle.overflowX === 'scroll'),
        )
        const headerCells = Array.from(table.querySelectorAll('th'))
        let clippedHeaderCells = 0

        if (visible) {
          for (const th of headerCells) {
            const thRect = th.getBoundingClientRect()
            if (thRect.width <= 0 || thRect.height <= 0) continue
            const thStyle = window.getComputedStyle(th)
            const cellOverflow = th.scrollWidth - th.clientWidth > 2
            let rangeOverflow = false
            const walker = document.createTreeWalker(th, NodeFilter.SHOW_TEXT)
            let textNode = walker.nextNode()
            while (textNode) {
              if (textNode.textContent && textNode.textContent.trim().length > 0) {
                const range = document.createRange()
                range.selectNodeContents(textNode)
                const rects = Array.from(range.getClientRects())
                for (const r of rects) {
                  if (
                    r.left < thRect.left - 2
                    || r.right > thRect.right + 2
                    || r.top < thRect.top - 2
                    || r.bottom > thRect.bottom + 2
                  ) {
                    rangeOverflow = true
                    break
                  }
                }
              }
              if (rangeOverflow) break
              textNode = walker.nextNode()
            }

            if (rangeOverflow || (cellOverflow && (thStyle.overflowX === 'hidden' || thStyle.overflowX === 'clip' || thStyle.overflow === 'hidden'))) {
              clippedHeaderCells += 1
            }
          }
        }

        const tableOverflowPx = (!visible || insideScrollWrapper)
          ? 0
          : Math.max(0, Math.round(tableRect.right - viewportWidth))

        tables.push({
          tableIndex: tIdx,
          visible,
          headerCellCount: headerCells.length,
          clippedHeaderCells,
          headerContained: visible ? clippedHeaderCells === 0 && tableOverflowPx <= 1 : true,
          tableOverflowPx,
          insideScrollWrapper,
        })
      }

      const dialogVisible = Boolean(
        document.querySelector('[role="dialog"], dialog[open], [aria-modal="true"]'),
      )

      const rawBodyText = (document.body?.innerText ?? '').replace(/\s+/gu, ' ').trim().slice(0, 2000)

      return {
        url: window.location.href,
        title: document.title,
        viewportWidth,
        viewportHeight,
        dialogVisible,
        visibleTextSample: rawBodyText,
        elements,
        geometry: {
          viewportWidth,
          viewportHeight,
          docScrollWidth,
          docOverflowPx,
          settled,
          clippedContainers,
          tables,
        },
      }
    },
    { obsId: options.obsId, limit: maxElements },
  )

  const sensitiveCheck = isSensitiveScreenState(
    {
      title: raw.title,
      visibleTextSample: raw.visibleTextSample,
      elements: raw.elements,
    },
    raw.url,
    options.extraSecrets,
  )

  const unsanitizedObs: DomObservation = {
    obsId: options.obsId,
    capturedAt: new Date().toISOString(),
    url: raw.url,
    title: raw.title,
    viewport: { width: raw.viewportWidth, height: raw.viewportHeight },
    theme: options.theme,
    locale: options.locale,
    dialogVisible: raw.dialogVisible,
    sensitiveScreen: sensitiveCheck.sensitive,
    sensitiveReasons: sensitiveCheck.reasons,
    elements: raw.elements,
    geometry: raw.geometry,
    visibleTextSample: raw.visibleTextSample,
  }

  return sanitizeDomObservation(unsanitizedObs, options.extraSecrets)
}

export type ElementIdValidationResult =
  | { readonly ok: true; readonly node: InteractiveElementNode }
  | { readonly ok: false; readonly reason: string }

export function validateObservationElementId(
  targetId: string,
  activeObservation: DomObservation,
): ElementIdValidationResult {
  const separatorIndex = targetId.lastIndexOf(':')
  if (separatorIndex <= 0) {
    return { ok: false, reason: `invalid_element_id_format:${targetId}` }
  }
  const targetObsId = targetId.slice(0, separatorIndex)
  if (targetObsId !== activeObservation.obsId) {
    return {
      ok: false,
      reason: `stale_element_id:${targetId}:expected_obs_${activeObservation.obsId}`,
    }
  }
  const node = activeObservation.elements.find((item) => item.id === targetId)
  if (!node) {
    return { ok: false, reason: `unknown_element_id:${targetId}` }
  }
  if (!node.visible) {
    return { ok: false, reason: `element_not_visible:${targetId}` }
  }
  if (node.disabled) {
    return { ok: false, reason: `element_disabled:${targetId}` }
  }
  return { ok: true, node }
}

export function formatDomObservationForPrompt(
  obs: DomObservation,
  extraSecrets?: readonly string[],
): string {
  const safe = sanitizeDomObservation(obs, extraSecrets)
  const lines: string[] = [
    `Observation ${safe.obsId} | url=${safe.url} | viewport=${safe.viewport.width}x${safe.viewport.height} | theme=${safe.theme} | locale=${safe.locale} | dialog=${String(safe.dialogVisible)}`,
    `Geometry: docOverflowPx=${safe.geometry.docOverflowPx}, clippedContainers=${safe.geometry.clippedContainers.length}, tables=${safe.geometry.tables.length}, settled=${String(safe.geometry.settled)}`,
  ]
  if (safe.sensitiveScreen) {
    lines.push(`SensitiveScreen: TRUE (${safe.sensitiveReasons.join(', ')}) — screenshot and element labels withheld for privacy.`)
  }
  if (safe.geometry.clippedContainers.length > 0) {
    const hints = safe.geometry.clippedContainers
      .slice(0, 6)
      .map((c) => `${c.selectorHint}(x:${c.overflowX},y:${c.overflowY})`)
      .join(', ')
    lines.push(`ClippedContainers: ${hints}`)
  }
  if (safe.geometry.tables.length > 0) {
    const summary = safe.geometry.tables
      .map((t) => `table#${t.tableIndex}(visible:${String(t.visible)},headers:${t.headerCellCount},clipped:${t.clippedHeaderCells},contained:${String(t.headerContained)},overflowPx:${t.tableOverflowPx})`)
      .join(', ')
    lines.push(`Tables: ${summary}`)
  }
  lines.push('Interactive Elements:')
  for (const el of safe.elements.filter((item) => item.visible).slice(0, 45)) {
    lines.push(`- ${el.id} [${el.role}] "${el.name}" (${el.bbox.x},${el.bbox.y},${el.bbox.width}x${el.bbox.height})${el.disabled ? ' [disabled]' : ''}`)
  }
  return lines.join('\n')
}
