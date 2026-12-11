import type { DatabaseSync } from 'node:sqlite'
import { ambientAlertMetaSchema } from '@hachimi/protocol'
import type { AmbientAlertMeta } from '@hachimi/protocol'
import { ambientAlertsV2SchemaAvailable } from './migration-ambient-alerts-v2.ts'

function clampChars(text: string, max: number) {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  let end = max
  if (end > 0 && trimmed.charCodeAt(end - 1) >= 0xd800 && trimmed.charCodeAt(end - 1) <= 0xdbff) end--
  return trimmed.slice(0, end).trim()
}

export type AmbientAlertPushPreview = {
  sourceLabel: string
  urgency: 'high' | 'medium'
  title: string
  summary?: string
  sender?: string
  subject?: string
  count: number
}

export function readAmbientAlertMetadata(db: DatabaseSync, messageId: string): AmbientAlertMeta | undefined {
  if (!ambientAlertsV2SchemaAvailable(db)) return undefined
  const rows = db.prepare(`
    SELECT source_object_id, source_grant_id, grant_generation, source_label,
      urgency, title, summary, sender, subject, received_at_ms
    FROM ambient_alerts
    WHERE message_id = ?
    ORDER BY coalesce(item_order, 0), rowid
    LIMIT 5
  `).all(messageId)
  if (rows.length === 0) return undefined
  const items = []
  for (const row of rows) {
    if ((row.urgency !== 'high' && row.urgency !== 'medium')
      || typeof row.title !== 'string' || !row.title.trim()
      || typeof row.summary !== 'string' || !row.summary.trim()
      || typeof row.source_label !== 'string' || !row.source_label.trim()) {
      return undefined
    }
    items.push({
      recordId: clampChars(String(row.source_object_id), 256),
      sourceGrantId: String(row.source_grant_id),
      grantGeneration: Number(row.grant_generation),
      sourceLabel: clampChars(row.source_label, 160),
      urgency: row.urgency,
      title: clampChars(row.title, 200),
      summary: clampChars(row.summary, 1000),
      ...(typeof row.sender === 'string' && row.sender.trim() && { sender: clampChars(row.sender, 320) }),
      ...(typeof row.subject === 'string' && row.subject.trim() && { subject: clampChars(row.subject, 500) }),
      ...(typeof row.received_at_ms === 'number' && Number.isFinite(row.received_at_ms) && { receivedAtMs: row.received_at_ms }),
    })
  }
  const parsed = ambientAlertMetaSchema.safeParse({
    sourceLabel: items[0]!.sourceLabel,
    items,
  })
  return parsed.success ? parsed.data : undefined
}

export function readAmbientAlertPushPreview(db: DatabaseSync, messageId: string): AmbientAlertPushPreview | undefined {
  if (!ambientAlertsV2SchemaAvailable(db)) return undefined
  const rows = db.prepare(`
    SELECT source_label, urgency, title, summary, sender, subject
    FROM ambient_alerts
    WHERE message_id = ?
    ORDER BY coalesce(item_order, 0), rowid
    LIMIT 5
  `).all(messageId)
  const structured = rows.filter((row) =>
    (row.urgency === 'high' || row.urgency === 'medium')
    && typeof row.title === 'string' && row.title.trim().length > 0
    && typeof row.source_label === 'string' && row.source_label.trim().length > 0)
  if (structured.length === 0) return undefined
  const lead = structured.find((row) => row.urgency === 'high') ?? structured[0]!
  return {
    sourceLabel: String(lead.source_label).trim(),
    urgency: lead.urgency as 'high' | 'medium',
    title: String(lead.title).trim(),
    ...(typeof lead.summary === 'string' && lead.summary.trim() && { summary: lead.summary.trim() }),
    ...(typeof lead.sender === 'string' && lead.sender.trim() && { sender: lead.sender.trim() }),
    ...(typeof lead.subject === 'string' && lead.subject.trim() && { subject: lead.subject.trim() }),
    count: structured.length,
  }
}
