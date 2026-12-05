import type { HumanInputAction } from '@hachimi/protocol'

export type ScreencastQualityPreset = 'fluid' | 'sharp'

export type CanvasRect = {
  left: number
  top: number
  width: number
  height: number
}

export type SelectOptionItem = {
  value: string
  label: string
  selected: boolean
  disabled: boolean
}

export type SelectOverlayState = {
  x: number
  y: number
  multiple: boolean
  options: SelectOptionItem[]
}

export type ScreencastMeta = {
  scopeId: string
  targetId: string
  browserEpoch: number
  url: string
  title: string
  canGoBack: boolean
}

export type ScreencastServerMessage =
  | ({ type: 'meta' } & ScreencastMeta)
  | {
    type: 'frame'
    scopeId?: string
    targetId: string
    browserEpoch: number
    data: string
    width?: number
    height?: number
    metadata?: { deviceWidth?: number; deviceHeight?: number }
  }
  | { type: 'input_result'; seq: number; ok: boolean; data?: unknown; error?: string }
  | { type: 'error'; code?: string; message?: string }

export const LOGICAL_CANVAS_WIDTH = 1280
export const LOGICAL_CANVAS_HEIGHT = 800

export function mapCanvasPoint(
  clientX: number,
  clientY: number,
  rect: CanvasRect,
  logicalWidth = LOGICAL_CANVAS_WIDTH,
  logicalHeight = LOGICAL_CANVAS_HEIGHT,
): { x: number; y: number } {
  if (rect.width <= 0 || rect.height <= 0 || logicalWidth <= 0 || logicalHeight <= 0) {
    return { x: 0, y: 0 }
  }
  const targetRatio = logicalWidth / logicalHeight
  const rectRatio = rect.width / rect.height
  let renderWidth = rect.width
  let renderHeight = rect.height
  let offsetX = 0
  let offsetY = 0
  if (rectRatio > targetRatio) {
    renderWidth = rect.height * targetRatio
    offsetX = (rect.width - renderWidth) / 2
  } else if (rectRatio < targetRatio) {
    renderHeight = rect.width / targetRatio
    offsetY = (rect.height - renderHeight) / 2
  }
  const rawX = ((clientX - rect.left - offsetX) / renderWidth) * logicalWidth
  const rawY = ((clientY - rect.top - offsetY) / renderHeight) * logicalHeight
  return {
    x: Math.min(logicalWidth, Math.max(0, Math.round(rawX))),
    y: Math.min(logicalHeight, Math.max(0, Math.round(rawY))),
  }
}

export function normalizeBrowserUrl(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  if (/^(?:https?:\/\/|about:)/iu.test(trimmed)) return trimmed
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//u.test(trimmed)) return trimmed
  if (/^(?:javascript|data|file|vbscript):/iu.test(trimmed)) return null
  return 'https://' + trimmed
}

export function screencastSubscribeParams(preset: ScreencastQualityPreset, mobile: boolean) {
  if (preset === 'sharp') {
    return mobile
      ? { maxWidth: 960, maxHeight: 600, quality: 75 }
      : { maxWidth: 1280, maxHeight: 800, quality: 82 }
  }
  return mobile
    ? { maxWidth: 720, maxHeight: 450, quality: 55 }
    : { maxWidth: 1280, maxHeight: 800, quality: 65 }
}

export function eventModifiers(event: {
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
}): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
}

export function pointerButtonName(button: number): 'none' | 'left' | 'middle' | 'right' {
  if (button === 0) return 'left'
  if (button === 1) return 'middle'
  if (button === 2) return 'right'
  return 'none'
}

type FunctionalKeySpec = {
  code: string
  windowsVirtualKeyCode: number
  text?: string
  unmodifiedText?: string
}

const functionalKeys: Record<string, FunctionalKeySpec> = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  Delete: { code: 'Delete', windowsVirtualKeyCode: 46 },
  Home: { code: 'Home', windowsVirtualKeyCode: 36 },
  End: { code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { code: 'PageUp', windowsVirtualKeyCode: 33 },
  PageDown: { code: 'PageDown', windowsVirtualKeyCode: 34 },
}

function isSelectOption(value: unknown): value is SelectOptionItem {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.value === 'string'
    && typeof record.label === 'string'
    && typeof record.selected === 'boolean'
    && typeof record.disabled === 'boolean'
}

export function parseSelectInspectResult(data: unknown): { multiple: boolean; options: SelectOptionItem[] } | null {
  if (typeof data !== 'object' || data === null) return null
  const record = data as Record<string, unknown>
  if (record.found === false) return null
  if (!Array.isArray(record.options)) return null
  const options = record.options.filter(isSelectOption)
  if (options.length === 0) return null
  return { multiple: Boolean(record.multiple), options }
}

export function parseScreencastServerMessage(raw: string): ScreencastServerMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) return null
    const record = parsed as Record<string, unknown>
    if (record.type === 'meta' && typeof record.scopeId === 'string') {
      return parsed as ScreencastServerMessage
    }
    if (record.type === 'frame' && typeof record.data === 'string') {
      return parsed as ScreencastServerMessage
    }
    if (record.type === 'input_result' && typeof record.seq === 'number' && typeof record.ok === 'boolean') {
      return parsed as ScreencastServerMessage
    }
    if (record.type === 'error') {
      return parsed as ScreencastServerMessage
    }
    return null
  } catch {
    return null
  }
}

export type KeyEventLike = {
  key: string
  code?: string
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  repeat?: boolean
  isComposing?: boolean
  keyCode?: number
}

export function createScreencastInputController(deps: {
  sendAction: (action: HumanInputAction) => number
  onCopyText: (text: string) => void
  onSelectMenu: (menu: SelectOverlayState | null) => void
}) {
  let composing = false
  let justCommittedText: string | null = null
  const pendingCopySeqs = new Set<number>()
  let pendingSelectInspect: { seq: number; x: number; y: number } | null = null

  function reset() {
    composing = false
    justCommittedText = null
    pendingCopySeqs.clear()
    pendingSelectInspect = null
  }

  function handleCompositionStart(text: string) {
    composing = true
    justCommittedText = null
    deps.sendAction({ kind: 'ime_composition', text })
  }

  function handleCompositionUpdate(text: string) {
    composing = true
    deps.sendAction({ kind: 'ime_composition', text })
  }

  function handleCompositionEnd(data: string, target: { value: string }) {
    composing = false
    const text = data || target.value
    target.value = ''
    justCommittedText = text || null
    if (text) {
      deps.sendAction({ kind: 'insert_text', text })
    }
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(() => {
        if (!composing) justCommittedText = null
      })
    }
  }

  function handleInput(inputType: string | undefined, target: { value: string }) {
    if (composing) return
    if (inputType === 'insertFromComposition' || (justCommittedText !== null && target.value === justCommittedText)) {
      target.value = ''
      return
    }
    justCommittedText = null
    if (inputType === 'deleteContentBackward' && !target.value) {
      const spec = functionalKeys.Backspace!
      deps.sendAction({ kind: 'key', type: 'keyDown', key: 'Backspace', ...spec })
      deps.sendAction({ kind: 'key', type: 'keyUp', key: 'Backspace', ...spec })
      return
    }
    const text = target.value
    target.value = ''
    if (text) {
      deps.sendAction({ kind: 'insert_text', text })
    }
  }

  function handleKeyDown(event: KeyEventLike): boolean {
    if (composing || event.isComposing || event.keyCode === 229) return false
    justCommittedText = null
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'c') {
      const seq = deps.sendAction({ kind: 'copy' })
      if (seq >= 0) pendingCopySeqs.add(seq)
      return true
    }
    const spec = functionalKeys[event.key]
    if (!spec) return false
    deps.sendAction({
      kind: 'key',
      type: 'keyDown',
      key: event.key,
      code: event.code || spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      ...(spec.text !== undefined ? { text: spec.text } : {}),
      ...(spec.unmodifiedText !== undefined ? { unmodifiedText: spec.unmodifiedText } : {}),
      modifiers: eventModifiers(event),
      ...(event.repeat ? { autoRepeat: true } : {}),
    })
    return true
  }

  function handleKeyUp(event: KeyEventLike): boolean {
    if (composing || event.isComposing || event.keyCode === 229) return false
    const spec = functionalKeys[event.key]
    if (!spec) return false
    deps.sendAction({
      kind: 'key',
      type: 'keyUp',
      key: event.key,
      code: event.code || spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
      modifiers: eventModifiers(event),
    })
    return true
  }

  function handlePaste(text: string) {
    if (!text) return
    deps.sendAction({ kind: 'insert_text', text })
  }

  function inspectSelectAt(x: number, y: number) {
    const seq = deps.sendAction({ kind: 'select_inspect', x, y })
    if (seq >= 0) pendingSelectInspect = { seq, x, y }
  }

  function handleInputResult(msg: { seq: number; ok: boolean; data?: unknown }) {
    if (pendingCopySeqs.delete(msg.seq)) {
      if (msg.ok && typeof msg.data === 'object' && msg.data !== null && 'text' in msg.data) {
        const text = (msg.data as { text?: unknown }).text
        if (typeof text === 'string') deps.onCopyText(text)
      }
      return
    }
    if (pendingSelectInspect && pendingSelectInspect.seq === msg.seq) {
      const { x, y } = pendingSelectInspect
      pendingSelectInspect = null
      if (!msg.ok) return
      const parsed = parseSelectInspectResult(msg.data)
      if (parsed) {
        deps.onSelectMenu({ x, y, multiple: parsed.multiple, options: parsed.options })
      }
    }
  }

  return {
    reset,
    handleCompositionStart,
    handleCompositionUpdate,
    handleCompositionEnd,
    handleInput,
    handleKeyDown,
    handleKeyUp,
    handlePaste,
    inspectSelectAt,
    handleInputResult,
  }
}
