import { hasExternalForget } from '../db/memory-privacy.ts'
import { createHash } from 'node:crypto'
import { summarizeLiveWatchLinks } from '../db/ambient-watch.ts'
import { listRouterAmbientExposures, routerAmbientRevision, routerRadarPermissions } from '../db/router-ambient.ts'
import type { RouterAmbientExposureEntry } from '../db/router-ambient.ts'
import { routerBypassedMessages, routerCurrentOrigin, routerDirectory, routerHandoffs, routerOrigins } from '../db/router-context.ts'
import { memoryChanges } from '../db/memory-diff.ts'
import { memoryKey, memoryTailLimitBytes } from '../memory-format.ts'
import { memoryUpdateBlocks } from './prompt-blocks.ts'
import { readRouterBinding } from '../db/router-sessions.ts'
import { routerSeedMemory } from '../router-seed-memory.ts'
import { workerMemoryAt, workerMemoryPrivacyRevision } from '../db/memory-items.ts'
import { readAmbientRadar } from '../db/primary-read.ts'
import type { openDatabase } from '../db/database.ts'
import type { readTaskContext } from '../db/primary-read.ts'
import type { readRouterSession, RouterProjection, RouterTarget } from '../db/router-sessions.ts'
import type { TurnV2 } from '@hachimi/protocol'
import type { VaultStore } from '../security/vault-store.ts'
import { withRedactor } from './connector-redaction.ts'
import { projectAmbientText } from './ambient-public-data.ts'

export const routerDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

type Digests = Record<string, string>
const digestEntries = <T>(rows: T[], key: (row: T) => string): Digests =>
  Object.fromEntries(rows.map((row) => [key(row), routerDigest(row)]))
const changed = <T>(entries: T[], key: (row: T) => string, before: Digests, after: Digests) =>
  entries.filter((entry) => before[key(entry)] !== after[key(entry)])
const removed = (before: Digests, after: Digests) => Object.keys(before).filter((key) => !Object.hasOwn(after, key))

export function routerPrivacy(db: ReturnType<typeof openDatabase>, vault: VaultStore | undefined, now: number) {
  const ready = vault?.status().status === 'ready'
  const permissions = ready ? routerRadarPermissions(db, now) : []
  const radar = digestEntries(permissions.map(({ expiry: _expiry, ...permission }) => permission), ({ watch }) => watch)
  return { privacy: workerMemoryPrivacyRevision(db), vault: ready, radar, permissions }
}

export type StatelessAmbientExposureTracker = {
  record(entries: readonly RouterAmbientExposureEntry[]): void
  isRevoked(now?: number): boolean
  hasExposures(): boolean
  entries(): RouterAmbientExposureEntry[]
}

export function createStatelessAmbientTracker(
  db: ReturnType<typeof openDatabase>,
  vault?: VaultStore,
): StatelessAmbientExposureTracker {
  const exposed = new Map<string, RouterAmbientExposureEntry>()
  return {
    record(entries) {
      for (const entry of entries) {
        const key = `${entry.watchId}\0${entry.grantId}\0${entry.grantGeneration}\0${entry.permissionDigest}`
        if (!exposed.has(key)) exposed.set(key, entry)
      }
    },
    isRevoked(now = Date.now()) {
      if (exposed.size === 0) return false
      if (!vault || vault.status().status !== 'ready') return true
      const current = routerPrivacy(db, vault, now)
      if (!current.vault) return true
      for (const entry of exposed.values()) {
        if (current.radar[entry.watchId] !== entry.permissionDigest) return true
      }
      return false
    },
    hasExposures() {
      return exposed.size > 0
    },
    entries() {
      return [...exposed.values()]
    },
  }
}

export function topLevelRadarExposures(
  db: ReturnType<typeof openDatabase>,
  vault: VaultStore | undefined,
  now: number,
): RouterAmbientExposureEntry[] {
  const privacy = routerPrivacy(db, vault, now)
  if (!privacy.vault) return []
  const rawRadar = readAmbientRadar(db, now)
  return rawRadar.flatMap((item) => {
    const permission = privacy.permissions.find(({ watch }) => watch === item.id)
    if (!permission || !Object.hasOwn(privacy.radar, item.id)) return []
    return [{
      watchId: item.id,
      grantId: permission.grant,
      grantGeneration: permission.generation,
      permissionDigest: privacy.radar[item.id]!,
    }]
  })
}

export function hasRevokedAmbientExposure(
  db: ReturnType<typeof openDatabase>,
  homeScope: string,
  current: Pick<RouterProjection, 'vault' | 'radar'>,
): boolean {
  const exposures = listRouterAmbientExposures(db, homeScope)
  if (exposures.length === 0) return false
  if (!current.vault) return true
  return exposures.some((row) => current.radar[row.watchId] !== row.permissionDigest)
}

export function routerPrivacyReduced(db: ReturnType<typeof openDatabase>, homeScope: string, memory: number, previous: Pick<RouterProjection, 'privacy' | 'vault' | 'radar'>,
  current: Pick<RouterProjection, 'privacy' | 'vault' | 'radar'>) {
  return (previous.privacy !== current.privacy && hasExternalForget(db, previous.privacy, homeScope, memory)) || (previous.vault && !current.vault)
    || Object.entries(previous.radar).some(([id, digest]) => current.radar[id] !== digest)
    || hasRevokedAmbientExposure(db, homeScope, current)
}

export function buildRouterEnvironmentProjection(db: ReturnType<typeof openDatabase>, sessionId: string,
  seq: number, memRevision: number, now: number, vault?: VaultStore, credentials?: readonly string[]) {
  const privacy = routerPrivacy(db, vault, now)
  const memory = workerMemoryAt(db, memRevision)
  const keys = new Set(memory.map(memoryKey))
  const tasks = routerDirectory(db, sessionId, seq, now)
  const rawRadar = privacy.vault && vault ? readAmbientRadar(db, now) : []
  const { secondaryWatchIds, linkedCountByWatchId } = summarizeLiveWatchLinks(db, rawRadar.map((item) => item.id), now)
  const ambient = privacy.vault && vault ? withRedactor(vault, (redact) => rawRadar.flatMap((item) => {
    if (secondaryWatchIds.has(item.id)) return []
    const permission = privacy.permissions.find(({ watch }) => watch === item.id)
    if (!permission) return []
    const { watch, grant, generation, expiry } = permission
    const linkedWatchCount = linkedCountByWatchId.get(watch) ?? 0
    return [{ watch, grant, generation, expiry, title: projectAmbientText(item.title, redact),
      anchor: projectAmbientText(item.anchor, redact), evidenceAt: item.evidenceAt,
      ...(item.timeUnknown && { timeUnknown: true }),
      ...(linkedWatchCount > 0 && { linkedWatchCount }),
      progress: item.progress && projectAmbientText(item.progress, redact) }]
  }), { credentials }) : []
  const ambientExposures: RouterAmbientExposureEntry[] = ambient.flatMap(({ watch, grant, generation }) =>
    Object.hasOwn(privacy.radar, watch)
      ? [{ watchId: watch, grantId: grant, grantGeneration: generation, permissionDigest: privacy.radar[watch]! }]
      : [],
  )
  const projectedRadar: Digests = Object.fromEntries(
    ambientExposures.map(({ watchId, permissionDigest }) => [watchId, permissionDigest]),
  )
  const projection: RouterProjection = {
    privacy: privacy.privacy, vault: privacy.vault, radar: projectedRadar,
    tasks: digestEntries(tasks, ({ id }) => id), memory: Object.fromEntries([...keys].map(k => [k, k])),
    ambient: digestEntries(ambient, ({ watch }) => watch),
  }
  return { memory, memoryKey, tasks, ambient, ambientExposures, ambientRevision: routerAmbientRevision(db), privacy, projection }
}

export function projectRouterInput(db: ReturnType<typeof openDatabase>, task: TurnV2,
  snapshot: ReturnType<typeof readTaskContext>, previous: ReturnType<typeof readRouterSession>, now: number,
  vault?: VaultStore, credentials?: readonly string[]) {
  const origin = routerCurrentOrigin(db, task)
  const current = snapshot.batchSources.length ? snapshot.batchSources : [{ ...origin, replyTo: snapshot.replyTo }]
  const members = current.map(({ messageId, seq }) => ({ messageId, seq }))
  const seq = origin.seq
  const settled = snapshot.maxSettledOrder
  const revision = Math.max(task.memoryRevision, previous.memory)
  const binding = readRouterBinding(db, task.sessionId)
  const env = buildRouterEnvironmentProjection(db, task.sessionId, seq, revision, now, vault, credentials)
  const { memory, tasks, ambient, projection } = env
  const target: RouterTarget = {
    seq, settled, memory: revision, ambient: env.ambientRevision,
    previousSeq: previous.seq, previousSettled: previous.settled, previousMemory: previous.memory, previousAmbient: previous.ambient,
    inputDigest: routerDigest(current), tasksDigest: routerDigest(projection.tasks), projection,
    exposedMemoryRevisions: [revision],
  }
  function material(seed: boolean) {
    const before = seed ? undefined : previous.projection
    const reseed = seed || Boolean(binding?.reseedPending || before?.memoryIndexPending)
    const known = new Set(Object.keys(before?.memory ?? {}))
    const changes = reseed ? [] : memoryChanges(db, known, memory)
    const updates = memoryUpdateBlocks(changes)
    const tail = reseed ? 0 : (before?.memoryTailBytes ?? 0) + updates.reduce((n, b) => n + Buffer.byteLength(b.text), 0)
    projection.memoryTailBytes = tail
    projection.memoryTailOverBudget = tail > memoryTailLimitBytes
    const memoryDelta = reseed ? routerSeedMemory(memory) : { memory: [], memoryIndex: [], budgets: undefined }
    const memberIds = members.map(({ messageId }) => messageId)
    const bypassed = seed ? [] : routerBypassedMessages(db, task.sessionId, previous.seq, seq, memberIds)
    const omitted = bypassed[20]
    return {
      current,
      omitted: omitted && { kind: 'bypassed' as const, sessionId: task.sessionId, fromSeq: omitted.seq, watermark: seq },
      background: seed
        ? routerOrigins(db, task, seq, settled, memberIds)
        : bypassed.slice(0, 20),
      tasks: changed(tasks, ({ id }) => id, before?.tasks ?? {}, projection.tasks),
      removedTasks: removed(before?.tasks ?? {}, projection.tasks),
      ...memoryDelta,
      updates, reseed,
      ambient: { revision: target.ambient, entries: changed(ambient, ({ watch }) => watch, before?.ambient ?? {}, projection.ambient),
        removed: removed(before?.ambient ?? {}, projection.ambient) },
      settled: routerHandoffs(db, task.sessionId, seq, settled, previous, seed),
    }
  }
  return { target, members, material, privacy: env.privacy, ambientExposures: env.ambientExposures }
}
