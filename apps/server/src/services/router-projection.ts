import { createHash } from 'node:crypto'
import { routerAmbientRevision, routerRadarPermissions } from '../db/router-ambient.ts'
import { routerBypassedMessages, routerCurrentOrigin, routerDirectory, routerHandoffs, routerOrigins } from '../db/router-context.ts'
import { memoryIdentity, routerSeedMemory } from '../router-seed-memory.ts'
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

export function routerPrivacyReduced(previous: Pick<RouterProjection, 'privacy' | 'vault' | 'radar'>,
  current: Pick<RouterProjection, 'privacy' | 'vault' | 'radar'>) {
  return previous.privacy !== current.privacy || (previous.vault && !current.vault)
    || Object.entries(previous.radar).some(([id, digest]) => current.radar[id] !== digest)
}

export function buildRouterEnvironmentProjection(db: ReturnType<typeof openDatabase>, sessionId: string,
  seq: number, memRevision: number, now: number, vault?: VaultStore, credentials?: readonly string[]) {
  const privacy = routerPrivacy(db, vault, now)
  const memory = workerMemoryAt(db, memRevision)
  const tasks = routerDirectory(db, sessionId, seq, now)
  const ambient = privacy.vault && vault ? withRedactor(vault, (redact) => readAmbientRadar(db, now).flatMap((item) => {
    const permission = privacy.permissions.find(({ watch }) => watch === item.id)
    if (!permission) return []
    const { watch, grant, generation, expiry } = permission
    return [{ watch, grant, generation, expiry, title: projectAmbientText(item.title, redact),
      anchor: projectAmbientText(item.anchor, redact), evidenceAt: item.evidenceAt,
      progress: item.progress && projectAmbientText(item.progress, redact) }]
  }), { credentials }) : []
  const memoryKey = (item: (typeof memory)[number]) => item.category + ':' + item.factKey
  const projection: RouterProjection = {
    privacy: privacy.privacy, vault: privacy.vault, radar: privacy.radar,
    tasks: digestEntries(tasks, ({ id }) => id), memory: digestEntries(memory, memoryKey),
    ambient: digestEntries(ambient, ({ watch }) => watch),
  }
  return { memory, memoryKey, tasks, ambient, ambientRevision: routerAmbientRevision(db), projection }
}

export function projectRouterInput(db: ReturnType<typeof openDatabase>, task: TurnV2,
  snapshot: ReturnType<typeof readTaskContext>, previous: ReturnType<typeof readRouterSession>, now: number,
  vault?: VaultStore, credentials?: readonly string[]) {
  const origin = routerCurrentOrigin(db, task)
  const current = snapshot.batchSources.length ? snapshot.batchSources : [{ ...origin, replyTo: snapshot.replyTo }]
  const members = current.map(({ messageId, seq }) => ({ messageId, seq }))
  const seq = origin.seq
  const settled = snapshot.maxSettledOrder
  const env = buildRouterEnvironmentProjection(db, task.sessionId, seq, task.memoryRevision, now, vault, credentials)
  const { memory, memoryKey, tasks, ambient, projection } = env
  const target: RouterTarget = {
    seq, settled, memory: task.memoryRevision, ambient: env.ambientRevision,
    previousSeq: previous.seq, previousSettled: previous.settled, previousMemory: previous.memory, previousAmbient: previous.ambient,
    inputDigest: routerDigest(current), tasksDigest: routerDigest(projection.tasks), projection,
  }
  function material(seed: boolean) {
    const before = seed ? undefined : previous.projection
    const memoryDelta = seed ? routerSeedMemory(memory) : {
      memory: changed(memory, memoryKey, before?.memory ?? {}, projection.memory),
      memoryIndex: before?.memoryIndexPending
        ? memory.filter((fact) => before.memory[memoryKey(fact)] === projection.memory[memoryKey(fact)]).map(memoryIdentity) : [],
    }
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
      removedMemory: removed(before?.memory ?? {}, projection.memory),
      ambient: { revision: target.ambient, entries: changed(ambient, ({ watch }) => watch, before?.ambient ?? {}, projection.ambient),
        removed: removed(before?.ambient ?? {}, projection.ambient) },
      settled: routerHandoffs(db, task.sessionId, seq, settled, previous, seed),
    }
  }
  return { target, members, material }
}
