import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { chatWatchVisibility, normalizeChatSuppressionFingerprint } from './ambient-watch-chat.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'

const nonBlankWTitleSql = "trim(replace(w.title, char(12288), ' ')) <> ''"
const anchorSchema = z.union([z.string(), z.array(z.string()).transform((questions) => questions.join('\n'))])

export function canonicalCrossSourceEntityKey(entityKind: string, entityId: string): { group: string; id: string } {
  const normId = normalizeChatSuppressionFingerprint(entityId)
  if (!normId) return { group: entityKind, id: '' }
  if (entityKind === 'github_repo' || entityKind === 'public_release' || entityKind === 'repo' || entityKind === 'release') {
    const repoMatch = /(?:^|\s)([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100})(?=\s|$)/iu.exec(normId)
    return { group: 'repo', id: repoMatch ? repoMatch[1]!.toLowerCase() : normId }
  }
  if (entityKind === 'arxiv_paper' || entityKind === 'paper') {
    const stripped = normId.replace(/^arxiv:\s*/iu, '')
    const arxivMatch = /\b(\d{4}\.\d{4,5})(?:v[1-9]\d{0,5})?\b/iu.exec(stripped)
    return { group: 'paper', id: arxivMatch ? arxivMatch[1]! : stripped }
  }
  return { group: entityKind, id: normId }
}

export type LiveAmbientWatchEvidence = {
  id: string
  grantId: string
  grantGeneration: number
  connectorKind: string
  entityKind: string
  entityId: string
  publicSearchQuery?: string
  title: string
  anchor: string
  progress?: string
  lastEvidenceAtMs: number
  expiresAtMs: number
  permission: {
    watch: string
    grant: string
    generation: number
    tools: string
    scope: string
    account: string
  }
}

export type LinkedAmbientWatchEvidence = LiveAmbientWatchEvidence & {
  linkReason: string
  linkedAtMs: number
}

export type AmbientWatchWithLinks = {
  watch: LiveAmbientWatchEvidence
  linked: LinkedAmbientWatchEvidence[]
}

function parseWatchEvidenceRow(row: Record<string, unknown>): LiveAmbientWatchEvidence {
  const snapshot = typeof row.public_snapshot_json === 'string'
    ? z.object({ text: z.string() }).safeParse(JSON.parse(row.public_snapshot_json)).data
    : undefined
  const id = String(row.id)
  const grantId = String(row.source_grant_id)
  const grantGeneration = Number(row.grant_generation)
  return {
    id,
    grantId,
    grantGeneration,
    connectorKind: String(row.connector_kind),
    entityKind: String(row.entity_kind),
    entityId: String(row.entity_id),
    ...(typeof row.public_search_query === 'string' && { publicSearchQuery: row.public_search_query }),
    title: String(row.title),
    anchor: anchorSchema.parse(JSON.parse(String(row.user_context_anchor))),
    ...(snapshot && { progress: snapshot.text }),
    lastEvidenceAtMs: Number(row.last_evidence_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    permission: {
      watch: id,
      grant: grantId,
      generation: grantGeneration,
      tools: String(row.tool_versions_json),
      scope: String(row.allowed_scope_json),
      account: String(row.connected_account_id),
    },
  }
}

export function readAmbientWatchWithLinks(db: DatabaseSync, watchId: string, now: number): AmbientWatchWithLinks | undefined {
  const visW = chatWatchVisibility(db, 'w', 'g')
  const primaryRow = db.prepare(`
    SELECT w.id, w.source_grant_id, w.grant_generation, w.title, w.user_context_anchor,
      w.entity_kind, w.entity_id, w.public_search_query, w.public_snapshot_json,
      w.last_evidence_at_ms, w.expires_at_ms,
      g.connector_kind, g.tool_versions_json, g.allowed_scope_json, g.connected_account_id
    FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
    WHERE w.id = ?
      AND g.enabled = 1 AND g.last_status NOT IN ('paused','revoked','stale')
      AND w.approval_status = 'approved' AND w.status IN ('watching','notified')
      AND w.expires_at_ms > ? AND ${nonBlankWTitleSql} AND ${visW.sql}
  `).get(watchId, now, ...visW.params) as Record<string, unknown> | undefined
  if (!primaryRow) return undefined
  const watch = parseWatchEvidenceRow(primaryRow)
  if (!ambientV5SchemaAvailable(db)) return { watch, linked: [] }

  const visF = chatWatchVisibility(db, 'fw', 'fg')
  const visT = chatWatchVisibility(db, 'tw', 'tg')
  const linkedRows = db.prepare(`
    SELECT
      l.reason AS link_reason, l.created_at_ms AS linked_at_ms,
      lw.id, lw.source_grant_id, lw.grant_generation, lw.title, lw.user_context_anchor,
      lw.entity_kind, lw.entity_id, lw.public_search_query, lw.public_snapshot_json,
      lw.last_evidence_at_ms, lw.expires_at_ms,
      lg.connector_kind, lg.tool_versions_json, lg.allowed_scope_json, lg.connected_account_id
    FROM watch_links l
    JOIN watch_items fw ON fw.id = l.from_watch_id
      AND fw.source_grant_id = l.from_grant_id AND fw.grant_generation = l.from_grant_generation
    JOIN ambient_source_grants fg ON fg.id = fw.source_grant_id AND fg.grant_generation = fw.grant_generation
    JOIN watch_items tw ON tw.id = l.to_watch_id
      AND tw.source_grant_id = l.to_grant_id AND tw.grant_generation = l.to_grant_generation
    JOIN ambient_source_grants tg ON tg.id = tw.source_grant_id AND tg.grant_generation = tw.grant_generation
    JOIN watch_items lw ON lw.id = CASE WHEN l.from_watch_id = ? THEN l.to_watch_id ELSE l.from_watch_id END
    JOIN ambient_source_grants lg ON lg.id = lw.source_grant_id AND lg.grant_generation = lw.grant_generation
    WHERE (l.from_watch_id = ? OR l.to_watch_id = ?)
      AND fg.enabled = 1 AND fg.last_status NOT IN ('paused','revoked','stale')
      AND fw.approval_status = 'approved' AND fw.status IN ('watching','notified') AND fw.expires_at_ms > ? AND ${visF.sql}
      AND tg.enabled = 1 AND tg.last_status NOT IN ('paused','revoked','stale')
      AND tw.approval_status = 'approved' AND tw.status IN ('watching','notified') AND tw.expires_at_ms > ? AND ${visT.sql}
      AND trim(replace(lw.title, char(12288), ' ')) <> ''
    ORDER BY lw.last_evidence_at_ms DESC, lw.id ASC
    LIMIT 16
  `).all(watchId, watchId, watchId, now, ...visF.params, now, ...visT.params) as Record<string, unknown>[]

  const seen = new Set<string>([watch.id])
  const linked: LinkedAmbientWatchEvidence[] = []
  for (const row of linkedRows) {
    const entry = parseWatchEvidenceRow(row)
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    linked.push({
      ...entry,
      linkReason: String(row.link_reason),
      linkedAtMs: Number(row.linked_at_ms),
    })
  }
  return { watch, linked }
}

export function summarizeLiveWatchLinks(db: DatabaseSync, watchIds: readonly string[], now: number): {
  secondaryWatchIds: Set<string>
  linkedCountByWatchId: Map<string, number>
} {
  const secondaryWatchIds = new Set<string>()
  const linkedCountByWatchId = new Map<string, number>()
  if (!ambientV5SchemaAvailable(db) || watchIds.length === 0) {
    return { secondaryWatchIds, linkedCountByWatchId }
  }
  const present = new Set(watchIds)
  const visF = chatWatchVisibility(db, 'fw', 'fg')
  const visT = chatWatchVisibility(db, 'tw', 'tg')
  const edges = db.prepare(`
    SELECT l.from_watch_id, l.to_watch_id
    FROM watch_links l
    JOIN watch_items fw ON fw.id = l.from_watch_id
      AND fw.source_grant_id = l.from_grant_id AND fw.grant_generation = l.from_grant_generation
    JOIN ambient_source_grants fg ON fg.id = fw.source_grant_id AND fg.grant_generation = fw.grant_generation
    JOIN watch_items tw ON tw.id = l.to_watch_id
      AND tw.source_grant_id = l.to_grant_id AND tw.grant_generation = l.to_grant_generation
    JOIN ambient_source_grants tg ON tg.id = tw.source_grant_id AND tg.grant_generation = tw.grant_generation
    WHERE fg.enabled = 1 AND fg.last_status NOT IN ('paused','revoked','stale')
      AND fw.approval_status = 'approved' AND fw.status IN ('watching','notified') AND fw.expires_at_ms > ?
      AND trim(replace(fw.title, char(12288), ' ')) <> '' AND ${visF.sql}
      AND tg.enabled = 1 AND tg.last_status NOT IN ('paused','revoked','stale')
      AND tw.approval_status = 'approved' AND tw.status IN ('watching','notified') AND tw.expires_at_ms > ?
      AND trim(replace(tw.title, char(12288), ' ')) <> '' AND ${visT.sql}
    ORDER BY l.created_at_ms ASC, l.from_watch_id ASC, l.to_watch_id ASC
  `).all(now, ...visF.params, now, ...visT.params) as Array<{ from_watch_id: string; to_watch_id: string }>

  const neighbors = new Map<string, Set<string>>()
  for (const edge of edges) {
    const fromId = String(edge.from_watch_id)
    const toId = String(edge.to_watch_id)
    if (present.has(fromId)) {
      let set = neighbors.get(fromId)
      if (!set) { set = new Set(); neighbors.set(fromId, set) }
      set.add(toId)
    }
    if (present.has(toId)) {
      let set = neighbors.get(toId)
      if (!set) { set = new Set(); neighbors.set(toId, set) }
      set.add(fromId)
    }
    // Collapse secondary cross-source watch from top-level Router radar projection only when its target is already present
    // (breaking any symmetric cycle so the earlier/primary target stays visible for on-demand recall_context lookup).
    if (present.has(fromId) && present.has(toId) && !secondaryWatchIds.has(toId)) {
      secondaryWatchIds.add(fromId)
    }
  }
  for (const [watchId, set] of neighbors) {
    if (set.size > 0) linkedCountByWatchId.set(watchId, set.size)
  }
  return { secondaryWatchIds, linkedCountByWatchId }
}
