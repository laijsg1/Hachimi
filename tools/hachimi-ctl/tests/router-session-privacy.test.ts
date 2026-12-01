import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../../../apps/server/src/db/ambient.ts'
import { commitAmbientPage } from '../../../apps/server/src/db/ambient-watch.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { memoryRevision } from '../../../apps/server/src/db/memory-items.ts'
import { chunk, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 9500, interval: 25 }

it('rebuilds seeds after forgetting, radar revocation and expiry, then removes old private scopes', async () => {
  const fixture = await workbenchFixture()
  try {
    const keys = join(fixture.isolation.root, 'vault.keys.json')
    const wire = join(fixture.isolation.root, 'privacy-wire.jsonl')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    await fixture.start({ usage: true, steps: [chunk('privacy round complete')] }, { routerEnabled: true, fakeWireLog: wire, vaultKeysPath: keys })
    using db = openDatabase(fixture.isolation.database)
    const secretFact = 'memory-marker-' + randomUUID()
    const fact = randomUUID()
    const now = Date.now()
    db.prepare(`
      INSERT INTO memory_items(id,category,fact_key,content,status,created_revision,created_at_ms,updated_at_ms)
      VALUES(?,'preference','router-privacy',?,'active',?,?,?)
    `).run(fact, secretFact, memoryRevision(db), now, now)
    const source = {
      connectorKind: 'composio' as const, accountId: randomUUID(), connectedAccountId: randomUUID(), label: 'Github',
      tools: { GITHUB_LIST_NOTIFICATIONS: '1' }, scope: 'notifications', scopeHint: 'Read',
    }
    reconcileAmbientSources(db, [source], now)
    const grantId = String(db.prepare('SELECT id FROM ambient_source_grants WHERE account_id=?').get(source.accountId)?.id)
    const grant = () => getAmbientGrant(db, grantId)!
    const radar = 'radar-marker-' + randomUUID()
    const addWatch = (marker: string) => {
      const at = Date.now()
      expect(changeAmbientGrant(db, grantId, { action: 'approve', grantGeneration: grant().grantGeneration }, at, source)).toBe(true)
      expect(commitAmbientPage(db, grant(), { cursor: '{}', objects: [{ id: randomUUID(), version: '1', summary: marker,
        question: { kind: 'unanswered_question', title: marker, userContextAnchor: marker, entityKind: 'approved_topic', entityId: marker,
          queryTemplate: 'public_search', resolvedPublicQuery: marker, publicSearchQuery: marker, approvalStatus: 'approved' },
      }] }, at)).toBe(true)
    }
    addWatch(radar)

    async function round(text: string) {
      const { turn } = await fixture.send(randomUUID(), text)
      await expect.poll(() => db.prepare(`
        SELECT d.state FROM session_deliveries d JOIN session_bindings b USING(home_scope) WHERE d.turn_id=? AND b.router_id IS NOT NULL
      `).get(turn.id)?.state, poll).toBe('committed')
      const scope = db.prepare("SELECT home_scope,agy_session_id FROM session_bindings WHERE router_id IS NOT NULL AND status='ready'").get()!
      const frames = (await readFile(wire, 'utf8')).trim().split('\n').map((entry) => {
        const { direction, line } = JSON.parse(entry)
        return { direction, ...JSON.parse(line) }
      })
      const prompt = frames.filter(({ direction, method, params }) => direction === 'in' && method === 'session/prompt'
        && params.prompt.some(({ _meta }: { _meta?: Record<string, string> }) => _meta?.['hachimi/context'] === 'router')).at(-1)
      return { scope, prompt: JSON.stringify(prompt.params.prompt) }
    }

    const initial = await round('First allowed privacy projection')
    expect(initial.prompt).toContain(secretFact)
    expect(initial.prompt).toContain(radar)
    expect((await fixture.api('memory/items/' + fact, 'DELETE')).status).toBe(200)
    const forgotten = await round('After explicit forgetting')
    expect(forgotten.scope).not.toEqual(initial.scope)
    expect(forgotten.prompt).not.toContain(secretFact)
    expect(forgotten.prompt).toContain(radar)

    expect(changeAmbientGrant(db, grantId, { action: 'revoke', grantGeneration: grant().grantGeneration }, Date.now())).toBe(true)
    const revoked = await round('After revocation of the radar')
    expect(revoked.scope).not.toEqual(forgotten.scope)
    expect(revoked.prompt).not.toContain(radar)
    const expiring = 'expiring-' + randomUUID()
    addWatch(expiring)
    const live = await round('Before watch expiry')
    expect(live.scope).toEqual(revoked.scope)
    expect(live.prompt).toContain(expiring)
    db.prepare('UPDATE watch_items SET expires_at_ms=? WHERE title=?').run(Date.now() - 1, expiring)
    const expired = await round('After watch expiry')
    expect(expired.scope).not.toEqual(live.scope)
    expect(expired.prompt).not.toContain(expiring)
    expect(db.prepare('SELECT ambient_revision FROM router_sessions').get()?.ambient_revision).toBeGreaterThan(0)
    expect(db.prepare(`
      SELECT count(*) AS count FROM session_bindings WHERE router_id IS NOT NULL AND status='invalid'
    `).get()?.count).toBe(3)
  } finally { await fixture.close() }
}, 30_000)
