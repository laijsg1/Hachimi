import { AlertCircle, AlertTriangle, Info, Lightbulb, OctagonAlert } from 'lucide-react'
import { Children, cloneElement, isValidElement } from 'react'
import type { ReactElement, ReactNode } from 'react'

export type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'

const alertMeta = {
  note: { label: '备注', Icon: Info },
  tip: { label: '提示', Icon: Lightbulb },
  important: { label: '重要', Icon: AlertCircle },
  warning: { label: '注意', Icon: AlertTriangle },
  caution: { label: '警告', Icon: OctagonAlert },
} as const

const alertMarker = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)([\s\S]*)$/iu

function isBlankText(node: ReactNode) {
  return typeof node === 'string' && node.trim() === ''
}

export function extractMarkdownAlert(children: ReactNode): { kind: AlertKind; content: ReactNode[] } | null {
  const nodes = Children.toArray(children)
  const firstIndex = nodes.findIndex((node) => !isBlankText(node))
  if (firstIndex === -1) return null
  const first = nodes[firstIndex]
  if (!isValidElement<{ children?: ReactNode }>(first) || first.type !== 'p') return null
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
    ? [...before, cloneElement(first as ReactElement<{ children?: ReactNode }>, undefined, ...lead), ...after]
    : [...before, ...after]
  return { kind, content }
}

export function MarkdownAlertBlockquote({ children }: { children?: ReactNode }) {
  const alert = extractMarkdownAlert(children)
  if (!alert) return <blockquote>{children}</blockquote>
  const { label, Icon } = alertMeta[alert.kind]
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
