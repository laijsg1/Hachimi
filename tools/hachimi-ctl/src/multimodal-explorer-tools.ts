import { writeFile } from 'node:fs/promises'
import type { Page } from 'playwright-core'
import { validateObservationElementId } from './multimodal-dom-map.ts'
import {
  VIEWPORT_SIZES,
  type BatchExecutionReport,
  type DomObservation,
  type ExecutedActionRecord,
  type ExplorerActionKind,
  type ExplorerActionRequest,
  type FuzzControlChannel,
  type FuzzHoldOptions,
  type FuzzReleaseResult,
  type FuzzTimelineEvent,
  type FuzzTraceExport,
  type LocaleId,
  type MultimodalToolSpec,
  type ThemeId,
  type ViewportId,
} from './multimodal-types.ts'

export const EXPLORER_SYSTEM_PROMPT = [
  'You are Hachimi Multimodal Explorer (Pass 1), an autonomous visual & interactive QA agent.',
  'Inspect each full-resolution lossless screenshot together with the observation-scoped interactive element map and layout geometry.',
  'Always target elements strictly using IDs from the LATEST observation (format: obs_N:idx). Never reuse stale element IDs.',
  'Keep run_action_batch short and atomic (1 to 4 actions max). Batch execution aborts immediately on navigation, dialogs, layout shifts, or errors.',
  'Use semantic controller tools (run_compound_ws_race, pair_test_device, inject_composio_event) for timing-sensitive races and privileged setups so secrets never enter the prompt.',
  'Use report_finding whenever you see visual clipping, horizontal overflow, broken contrast, overlapping controls, or EN locale CJK leaks.',
  'Call finish_exploration once exploration goals are complete.',
].join('\n')

export const EXPLORER_TOOL_SPECS: readonly MultimodalToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'run_action_batch',
      description: 'Execute 1 to 4 atomic UI actions on the current page. Aborts immediately on navigation, dialog, layout shift, or error.',
      parameters: {
        type: 'object',
        properties: {
          actions: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['click', 'fill', 'press', 'hover', 'scroll', 'resize', 'set_theme', 'set_locale'] },
                elementId: { type: 'string' },
                value: { type: 'string' },
                key: { type: 'string' },
                deltaY: { type: 'number' },
                viewport: { type: 'string', enum: ['desktop-1440', 'narrow-768', 'mobile-390'] },
                theme: { type: 'string', enum: ['light', 'dark'] },
                locale: { type: 'string', enum: ['zh-CN', 'en-US'] },
              },
              required: ['kind'],
            },
          },
        },
        required: ['actions'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_compound_ws_race',
      description: 'Execute a deterministic WS hold -> UI action -> step -> manual release race inside the controller.',
      parameters: {
        type: 'object',
        properties: {
          triggerElementId: { type: 'string' },
          matchType: { type: 'string' },
          direction: { type: 'string', enum: ['server-to-client', 'client-to-server', 'both'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pair_test_device',
      description: 'Semantic controller tool to pair or revoke a secondary test device without exposing raw pairing tokens.',
      parameters: {
        type: 'object',
        properties: {
          operation: { type: 'string', enum: ['pair_second', 'revoke_second'] },
        },
        required: ['operation'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inject_composio_event',
      description: 'Semantic controller tool to trigger mock Composio OAuth, ambient event, or approval flow without exposing control tokens.',
      parameters: {
        type: 'object',
        properties: {
          eventKind: { type: 'string', enum: ['oauth_complete', 'ambient_event', 'approval_write'] },
        },
        required: ['eventKind'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'report_finding',
      description: 'Record a suspected visual or interactive defect for Pass 2 independent judge verification.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          severity: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
          summary: { type: 'string' },
          feature: { type: 'string' },
        },
        required: ['title', 'severity', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_exploration',
      description: 'Signal that Pass 1 exploration is complete.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
        },
      },
    },
  },
]

export function createNoopFuzzControlChannel(): FuzzControlChannel {
  const events: FuzzTimelineEvent[] = []
  let seq = 0
  let activeHoldId: string | null = null
  let blocked = false

  function push(kind: FuzzTimelineEvent['kind'], detail: string): void {
    seq += 1
    events.push({ seq, timestampMs: Date.now(), kind, detail })
  }

  return {
    isNoop: true,
    capabilities: { wsInterception: false },
    async hold(options?: FuzzHoldOptions) {
      activeHoldId = `noop_hold_${seq + 1}`
      push('hold', `noop holdId=${activeHoldId} dir=${options?.direction ?? 'server-to-client'} match=${options?.matchType ?? '*'}`)
      return { holdId: activeHoldId, active: false }
    },
    async release(holdId?: string): Promise<FuzzReleaseResult> {
      const targetId = holdId ?? activeHoldId ?? 'noop_hold_none'
      activeHoldId = null
      push('release', `noop holdId=${targetId} released=0 by=manual`)
      return { holdId: targetId, releasedCount: 0, releasedBy: 'manual' }
    },
    async disconnect(reason?: string) {
      push('disconnect', `noop reason=${reason ?? 'manual'}`)
      return { disconnected: false, count: 0 }
    },
    async blockReconnect(enabled: boolean) {
      blocked = enabled
      push('block_reconnect', `noop blocked=${String(blocked)}`)
      return { blocked: false }
    },
    async step() {
      push('step', 'noop stepped=false remaining=0')
      return { stepped: false, bufferedCount: 0 }
    },
    async exportTrace(outputPath?: string): Promise<FuzzTraceExport> {
      const trace: FuzzTraceExport = { version: 1, events: [...events], exportedPath: outputPath }
      if (outputPath) {
        await writeFile(outputPath, `${JSON.stringify(trace, null, 2)}\n`, 'utf8')
      }
      return trace
    },
  }
}

export type MutableSessionState = {
  viewport: ViewportId
  theme: ThemeId
  locale: LocaleId
  localeVerified: boolean
  hardErrors: string[]
  dialogTriggered: boolean
}

const VALID_ACTION_KINDS = new Set<ExplorerActionKind>([
  'click', 'fill', 'press', 'hover', 'scroll', 'resize', 'set_theme', 'set_locale',
])

export function parseActionRequests(rawActions: unknown): ExplorerActionRequest[] {
  if (!Array.isArray(rawActions)) return []
  const result: ExplorerActionRequest[] = []
  for (const item of rawActions.slice(0, 4)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const kind = typeof rec.kind === 'string' && VALID_ACTION_KINDS.has(rec.kind as ExplorerActionKind)
      ? (rec.kind as ExplorerActionKind)
      : null
    if (!kind) continue
    result.push({
      kind,
      elementId: typeof rec.elementId === 'string' ? rec.elementId : undefined,
      value: typeof rec.value === 'string' ? rec.value : undefined,
      key: typeof rec.key === 'string' ? rec.key : undefined,
      deltaY: typeof rec.deltaY === 'number' ? rec.deltaY : undefined,
      viewport: (rec.viewport === 'desktop-1440' || rec.viewport === 'narrow-768' || rec.viewport === 'mobile-390')
        ? rec.viewport
        : undefined,
      theme: (rec.theme === 'light' || rec.theme === 'dark') ? rec.theme : undefined,
      locale: (rec.locale === 'zh-CN' || rec.locale === 'en-US') ? rec.locale : undefined,
    })
  }
  return result
}

async function applyRealLocaleSwitch(page: Page, targetLocale: LocaleId): Promise<{
  readonly switched: boolean
  readonly note: string
}> {
  const storageValue = targetLocale === 'en-US' ? 'en' : 'zh-CN'
  const expectedLangPrefix = targetLocale === 'en-US' ? 'en' : 'zh'

  // 1. Try clicking an existing visible language switcher control in Hachimi UI if present
  const uiSwitched = await page.evaluate((target: string) => {
    const candidates = Array.from(document.querySelectorAll('button, [role="radio"], [role="option"], option'))
    for (const el of candidates) {
      const htmlEl = el as HTMLElement
      const dataLocale = htmlEl.getAttribute('data-locale') ?? htmlEl.getAttribute('value') ?? ''
      const label = (htmlEl.innerText || htmlEl.textContent || htmlEl.getAttribute('aria-label') || '').trim()
      const matchesEn = target === 'en' && (dataLocale === 'en' || dataLocale === 'en-US' || /^english$/iu.test(label))
      const matchesZh = target === 'zh-CN' && (dataLocale === 'zh-CN' || /^简体中文$|^中文$/u.test(label))
      if (matchesEn || matchesZh) {
        if (htmlEl.tagName.toLowerCase() === 'option' && htmlEl.parentElement instanceof HTMLSelectElement) {
          htmlEl.parentElement.value = htmlEl.getAttribute('value') ?? target
          htmlEl.parentElement.dispatchEvent(new Event('change', { bubbles: true }))
          return true
        }
        htmlEl.click()
        return true
      }
    }
    return false
  }, storageValue)

  // 2. Persist Hachimi's real i18n storage key ('hachimi.language') and reload so initI18n applies it
  if (!uiSwitched) {
    await page.evaluate((val: string) => {
      try {
        window.localStorage.setItem('hachimi.language', val)
      } catch {
        // Ignore storage errors on restricted origins
      }
    }, storageValue)
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 })
  }

  // 3. Verify the rendered app actually switched locale rather than faking document.documentElement.lang
  const verified = await page.evaluate((prefix: string) => {
    const lang = (document.documentElement.lang || '').toLowerCase()
    const stored = (() => {
      try {
        return window.localStorage.getItem('hachimi.language') ?? ''
      } catch {
        return ''
      }
    })()
    return {
      langMatches: lang.startsWith(prefix),
      stored,
      lang,
    }
  }, expectedLangPrefix)

  if (verified.langMatches) {
    return { switched: true, note: uiSwitched ? 'locale_switched_via_ui' : 'locale_switched_via_hachimi_storage' }
  }
  return {
    switched: false,
    note: `locale_switch_unverified:doc_lang=${verified.lang || 'empty'},stored=${verified.stored}`,
  }
}

export async function executeActionBatch(
  page: Page,
  actions: readonly ExplorerActionRequest[],
  activeObservation: DomObservation,
  state: MutableSessionState,
  stepIndex: number,
): Promise<BatchExecutionReport> {
  const bounded = actions.slice(0, 4)
  const records: ExecutedActionRecord[] = []
  let executed = 0
  let abortedReason: string | undefined

  const startUrl = page.url()
  const startErrorCount = state.hardErrors.length
  const startDialogVisible = activeObservation.dialogVisible
  const startOverflow = activeObservation.geometry.docOverflowPx
  state.dialogTriggered = false

  for (let i = 0; i < bounded.length; i += 1) {
    const action = bounded[i]
    if (!action) continue

    if (abortedReason) {
      records.push({
        stepIndex,
        actionIndex: i,
        action,
        obsId: activeObservation.obsId,
        status: 'aborted',
        note: abortedReason,
        timestampMs: Date.now(),
      })
      continue
    }

    let actionNote: string | undefined
    try {
      if (action.kind === 'click' || action.kind === 'fill' || action.kind === 'hover') {
        if (!action.elementId) {
          records.push({
            stepIndex,
            actionIndex: i,
            action,
            obsId: activeObservation.obsId,
            status: 'rejected',
            note: 'missing_element_id',
            timestampMs: Date.now(),
          })
          abortedReason = 'missing_element_id'
          continue
        }
        const check = validateObservationElementId(action.elementId, activeObservation)
        if (!check.ok) {
          records.push({
            stepIndex,
            actionIndex: i,
            action,
            obsId: activeObservation.obsId,
            status: 'rejected',
            note: check.reason,
            timestampMs: Date.now(),
          })
          abortedReason = check.reason
          continue
        }
        const locator = page.locator(`[data-hachimi-obs-id="${action.elementId}"]`).first()
        if (action.kind === 'click') {
          await locator.click({ timeout: 5_000 })
        } else if (action.kind === 'fill') {
          await locator.fill(action.value ?? '', { timeout: 5_000 })
        } else {
          await locator.hover({ timeout: 5_000 })
        }
      } else if (action.kind === 'press') {
        if (action.elementId) {
          const check = validateObservationElementId(action.elementId, activeObservation)
          if (!check.ok) {
            records.push({
              stepIndex,
              actionIndex: i,
              action,
              obsId: activeObservation.obsId,
              status: 'rejected',
              note: check.reason,
              timestampMs: Date.now(),
            })
            abortedReason = check.reason
            continue
          }
          const locator = page.locator(`[data-hachimi-obs-id="${action.elementId}"]`).first()
          await locator.focus({ timeout: 5_000 })
        }
        await page.keyboard.press(action.key ?? 'Enter')
      } else if (action.kind === 'scroll') {
        await page.mouse.wheel(0, action.deltaY ?? 300)
      } else if (action.kind === 'resize' && action.viewport) {
        state.viewport = action.viewport
        await page.setViewportSize(VIEWPORT_SIZES[action.viewport])
        abortedReason = 'viewport_changed'
      } else if (action.kind === 'set_theme' && action.theme) {
        state.theme = action.theme
        await page.emulateMedia({ colorScheme: action.theme })
        await page.evaluate((theme: ThemeId) => {
          document.documentElement.setAttribute('data-theme', theme)
        }, action.theme)
      } else if (action.kind === 'set_locale' && action.locale) {
        const outcome = await applyRealLocaleSwitch(page, action.locale)
        state.localeVerified = outcome.switched
        if (outcome.switched) {
          state.locale = action.locale
        }
        actionNote = outcome.note
        abortedReason = outcome.switched ? 'locale_changed' : outcome.note
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.split('\n')[0] ?? 'action_failed' : String(err)
      abortedReason = `action_error:${msg.slice(0, 120)}`
      records.push({
        stepIndex,
        actionIndex: i,
        action,
        obsId: activeObservation.obsId,
        status: 'aborted',
        note: abortedReason,
        timestampMs: Date.now(),
      })
      continue
    }

    executed += 1
    records.push({
      stepIndex,
      actionIndex: i,
      action,
      obsId: activeObservation.obsId,
      status: 'executed',
      ...(actionNote ? { note: actionNote } : {}),
      timestampMs: Date.now(),
    })

    if (!abortedReason && i < bounded.length - 1) {
      if (page.url() !== startUrl) {
        abortedReason = 'navigation_detected'
      } else if (state.dialogTriggered) {
        abortedReason = 'native_dialog_detected'
      } else if (state.hardErrors.length > startErrorCount) {
        abortedReason = 'runtime_error_detected'
      } else {
        const probe = await page.evaluate(() => ({
          dialogVisible: Boolean(document.querySelector('[role="dialog"], dialog[open], [aria-modal="true"]')),
          docOverflowPx: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
        })).catch(() => null)
        if (!probe) {
          abortedReason = 'context_navigated_or_closed'
        } else if (!startDialogVisible && probe.dialogVisible) {
          abortedReason = 'modal_dialog_appeared'
        } else if (Math.abs(probe.docOverflowPx - startOverflow) > 16) {
          abortedReason = 'layout_shift_detected'
        }
      }
    }
  }

  return { requested: bounded.length, executed, abortedReason, records }
}
