import { AlertCircle, AlertTriangle, Info, Lightbulb, OctagonAlert } from 'lucide-react'
import { Children, cloneElement, isValidElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'

export type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'

const alertMeta: Record<AlertKind, { labelKey: MessageKey; Icon: typeof Info }> = {
  note: { labelKey: 'common.alert.note', Icon: Info },
  tip: { labelKey: 'common.alert.tip', Icon: Lightbulb },
  important: { labelKey: 'common.alert.important', Icon: AlertCircle },
  warning: { labelKey: 'common.alert.warning', Icon: AlertTriangle },
  caution: { labelKey: 'common.alert.caution', Icon: OctagonAlert },
}

const alertMarker = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)([\s\S]*)$/iu

function isBlankText(node: ReactNode) {
  return typeof node === 'string' && node.trim() === ''
}

function isParagraphElement(
  node: ReactNode,
): node is ReactElement<{ children?: ReactNode; node?: { tagName?: string } }> {
  if (!isValidElement<{ children?: ReactNode; node?: { tagName?: string } }>(node)) return false
  return node.type === 'p' || node.props.node?.tagName === 'p'
}

export function extractMarkdownAlert(children: ReactNode): { kind: AlertKind; content: ReactNode[] } | null {
  const nodes = Children.toArray(children)
  const firstIndex = nodes.findIndex((node) => !isBlankText(node))
  if (firstIndex === -1) return null
  const first = nodes[firstIndex]
  if (!isParagraphElement(first)) return null
  const parts = Children.toArray(first.props.children)
  if (!parts.length || typeof parts[0] !== 'string') return null
  const match = alertMarker.exec(parts[0])
  if (!match?.[1]) return null
  const kind = match[1].toLowerCase() as AlertKind
  const tail = match[2] ?? ''
  const remaining = parts.slice(1)
  const rest = !tail && remaining[0] && isValidElement(remaining[0]) && remaining[0].type === 'br'
    ? remaining.slice(1)
    : remaining
  const lead = tail ? [tail, ...rest] : rest
  const hasLead = lead.some((node) => !isBlankText(node))
  const before = nodes.slice(0, firstIndex)
  const after = nodes.slice(firstIndex + 1)
  const content: ReactNode[] = hasLead
    ? [...before, cloneElement(first, undefined, ...lead), ...after]
    : [...before, ...after]
  return { kind, content }
}

export function MarkdownAlertBlockquote({ children }: { children?: ReactNode }) {
  const { t } = useI18n()
  const alert = extractMarkdownAlert(children)
  if (!alert) return <blockquote>{children}</blockquote>
  const { labelKey, Icon } = alertMeta[alert.kind]
  const label = t(labelKey)
  return (
    <aside className="markdown-alert" data-alert={alert.kind} aria-label={label}>
      <p className="markdown-alert-title">
        <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
        <span>{label}</span>
      </p>
      <div className="markdown-alert-body">{alert.content}</div>
    </aside>
  )
}
