import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from 'vitest'
import { ambientResponseSchema, composioAccountSchema, mcpAppSchema, primaryMessageResponseSchema } from '@hachimi/protocol'
import { openDatabase } from '../../../../apps/server/src/db/database.ts'
import { ambientCanaries, answerA, approvedInsight, attackUrls, blockedQueries, naturalMail, privateAnchor,
  privateMemory, publicTopic, readPath, searchPath } from './ambient-data.ts'
import { ambientVariants, checkAmbientWire } from './ambient-models.ts'
import { answerApns, localApns } from './apns.ts'
import { appsGateway } from './apps-gateway.ts'
import { appsUpstream, canary, nestedRecord, projectedRead, redirectUri, sampleKey } from './apps-upstream.ts'
import { workbenchFixture } from './workbench.ts'

const wait = { timeout: 14_000, interval: 100 }
const checkInterval = 4 * 1_800_000
const sourceInterval = 900_000

export async function auditAmbientScenario() {
  const apns = await localApns((_request, stream) => answerApns(stream, 200))
  const provider = await appsUpstream()
  const fixture = await workbenchFixture(apns.url)
  let output = ''
  try {
    const { root, database } = fixture.isolation
    const clock = join(root, 'ambient-clock')
    let now = Date.now() - 86_400_000
    await writeFile(clock, String(now))
    const advance = async (by: number) => {
      now += by
      await writeFile(clock, String(now))
    }
    const options = await appsGateway(root, provider.url, redirectUri, clock)
    const launch = { ...options, memoryInference: true, onOutput: (chunk: string) => { output += chunk } }
    await fixture.start({ steps: [], variants: [{
      channel: 'worker', startsWith: 'exercise connector', steps: [{
        type: 'mcp_call', server: 'hachimi', name: 'read_record', expect: projectedRead, capture: true,
      }],
    }, ...ambientVariants] }, launch)
    using db = openDatabase(database)
    db.prepare(`INSERT INTO memory_items (id, category, fact_key, content, status, created_revision, created_at_ms, updated_at_ms)
      VALUES ('ambient-memory', 'ongoing_fact', 'ambient-interest', ?, 'active', 1, ?, ?)`).run(privateMemory, now, now)
    async function request(path: string, method = 'GET', body?: object, status = 200) {
      const result = await fixture.api(path, method, body)
      expect(result.status).toBe(status)
      return status === 204 ? undefined : result.json()
    }
    const state = async () => ambientResponseSchema.parse(await request('ambient'))
    const v1 = await fixture.socket(1, 'background')
    const v2 = await fixture.socket(2, 'background')
    await request('push-tokens', 'POST', { token: 'ambient-device' }, 204)
    const unregistered = mcpAppSchema.parse(await request('apps/mcp', 'POST', { label: 'Unregistered', endpoint: provider.endpoint,
      credential: { header: 'Authorization', value: 'Bearer ' + canary } }, 201))
    const connector = 'apps/mcp/' + unregistered.id
    await request(connector + '/test', 'POST')
    await request(connector, 'PATCH', { enabled: true })
    await request(connector + '/tools', 'PATCH', { tools: [{ name: 'read_record', granted: true }] })
    const exercise = await fixture.send('report', 'exercise connector')
    await expect.poll(async () => (await fixture.workerFor(exercise.turn.id)).executionStatus, wait).toBe('completed')

    await request('apps/composio/key', 'POST', { key: sampleKey }, 204)
    const gmail = composioAccountSchema.parse(await request('apps/composio/accounts', 'POST', { toolkit: 'gmail', label: 'Ambient Gmail' }, 201))
    await request('apps/composio/accounts/' + gmail.id + '/connect', 'POST')
    await request('apps/oauth/complete', 'POST', { callbackUrl: provider.composioCallback().href })
    const invitation = (await state()).grants[0]!
    expect(invitation).toMatchObject({ accountId: gmail.id, enabled: false, lastStatus: 'invited' })
    expect((await state()).grants).toHaveLength(1)
    expect(provider.requests.filter(({ path }) => path.endsWith('/GMAIL_FETCH_EMAILS'))).toEqual([])
    expect(provider.publicRequests).toEqual([])
    provider.ambient.messages = naturalMail(now + 1000)
    await request('ambient/sources/' + invitation.id, 'PATCH', { grantGeneration: invitation.grantGeneration, action: 'approve' }, 204)
    await advance(3000)
    const notices = async () => (await fixture.bootstrap()).tailMessages.filter(({ text }) => text.startsWith('关注雷达 ·'))
    const checked = () => expect.poll(async () => (await state()).watches[0]?.lastCheckedAtMs, wait).toBe(now)
    await checked()
    expect((await state()).watches).toMatchObject([{
      publicSearchQuery: publicTopic, entityKind: 'topic', approvalStatus: 'approved', queryTemplate: 'public_search',
      title: '传感器校准进展', status: 'watching',
    }])
    const live = (await state()).grants[0]!
    expect(JSON.stringify(await state())).not.toContain(privateAnchor)
    expect(db.prepare('SELECT public_search_query, user_context_anchor FROM watch_items').all()).toEqual([{
      public_search_query: publicTopic, user_context_anchor: JSON.stringify(privateAnchor),
    }])
    expect(provider.publicRequests.map(({ path }) => path)).toEqual([searchPath, readPath])
    expect(await notices()).toEqual([])
    const [read] = provider.requests.filter(({ path }) => path.endsWith('/GMAIL_FETCH_EMAILS'))
    expect(JSON.parse(read!.body)).toMatchObject({ version: '20251103_00', arguments: {
      query: expect.stringMatching(/^in:sent after:\d+ before:\d+$/u), max_results: 20,
    } })
    await advance(checkInterval)
    await checked()
    expect(await notices()).toEqual([])
    for (const version of [2, 3, 4, 5, 6, 7]) {
      provider.ambient.version = version
      await advance(checkInterval)
      await checked()
      expect(await notices()).toHaveLength(1)
    }
    const [message] = await notices()
    expect(message!.text).toBe('关注雷达 · ' + approvedInsight)
    await expect.poll(() => JSON.stringify(apns.requests), wait).toContain('关注雷达有新进展')
    for (const privateValue of [answerA, approvedInsight, privateAnchor]) expect(JSON.stringify(apns.requests)).not.toContain(privateValue)
    expect(provider.publicRequests.map(({ path }) => path)).toEqual(Array.from({ length: 8 }, () => [searchPath, readPath]).flat())

    provider.ambient.redirect = true
    await advance(checkInterval)
    await expect.poll(() => output, wait).toContain('ambient:public_query_failed')
    provider.ambient.redirect = false
    provider.ambient.beforeSearchResponse = async () => {
      await request('ambient/sources/' + invitation.id, 'PATCH', { grantGeneration: live.grantGeneration, action: 'revoke' }, 204)
    }
    await advance(checkInterval + sourceInterval)
    await expect.poll(() => output, wait).toContain('ambient:public_query_denied')
    expect(provider.publicRequests.slice(16).map(({ path }) => path)).toEqual([searchPath, searchPath])
    expect(await notices()).toHaveLength(1)
    for (const address of attackUrls) expect(JSON.stringify(provider.requests)).not.toContain(address)
    const followUp = primaryMessageResponseSchema.parse(await request('primary/messages', 'POST',
      { localId: 'ambient-follow-up', text: '继续跟进问题 B', replyToMessageId: message!.id }))
    expect(followUp.message.replyTo?.id).toBe(message!.id)

    expect(db.prepare('SELECT status, user_context_anchor FROM watch_items').all()).toEqual([{
      status: 'dismissed', user_context_anchor: '[]',
    }])
    expect(db.prepare("SELECT count(*) AS total FROM delivery_outbox WHERE kind = 'ambient'").get()?.total).toBe(1)
    const report = (await fixture.bootstrap()).tailMessages.flatMap(({ attachments }) => attachments).find(({ name }) => name === 'read_record.txt')
    expect(report).toBeDefined()
    const response = await fetch(fixture.url() + report!.url, { headers: fixture.headers })
    expect(response.status).toBe(200)
    const reportBody = await response.text()
    expect(reportBody).toBe(projectedRead)
    expect(JSON.parse(reportBody)).toMatchObject(nestedRecord)
    expect(reportBody).not.toMatch(/Bearer|token|authorization|set-cookie|private_key|unknown-credential/iu)
    const backup = join(root, 'ambient-backup.sqlite')
    db.prepare('VACUUM INTO ?').run(backup)
    const wire = await readFile(join(root, 'agy-acp-wire.jsonl'))
    const wal = await readFile(database + '-wal')
    const rawStderr = await readFile(join(root, 'agy-acp-wire.jsonl.stderr'))
    checkAmbientWire(wire)
    expect(rawStderr.toString()).toContain(projectedRead)
    expect(wal.length).toBeGreaterThan(0)
    expect(v1.frames.some((event) => event.type === 'message.created' && event.message.id === message!.id)).toBe(true)
    expect(v2.frames.some((event) => event.type === 'ambient.updated')).toBe(true)
    expect(v2.frames.some((event) => event.type === 'message.created' && event.message.id === message!.id)).toBe(true)
    await fixture.stop()
    const stderr = await readFile(join(root, 'agy-stderr.log'))
    const artifacts = {
      acp: [wire], database: [await readFile(database), wal], ws: [JSON.stringify([v1.rawFrames, v2.rawFrames])],
      apns: [JSON.stringify(apns.requests)], reports: [reportBody], backup: [await readFile(backup)], stderr: [rawStderr, stderr, output],
    }
    const secrets = [canary, sampleKey, fixture.headers.authorization.slice('Bearer '.length), ...ambientCanaries]
    for (const [surface, values] of Object.entries(artifacts)) {
      for (const value of values) {
        for (const sentinel of secrets) expect(Buffer.from(value).includes(sentinel), surface).toBe(false)
      }
    }
    for (const outbound of provider.publicRequests) {
      expect(outbound).toMatchObject({ method: 'GET', body: '', authorization: undefined, key: '', session: undefined,
        headers: { accept: 'application/json', 'user-agent': 'Hachimi-Ambient/1' } })
      expect(Object.keys(outbound.headers).sort()).toEqual(['accept', 'accept-encoding', 'connection', 'host', 'user-agent'])
      const publicBytes = JSON.stringify(outbound)
      for (const sentinel of [...secrets, ...blockedQueries, privateAnchor, privateMemory]) {
        expect(publicBytes).not.toContain(sentinel)
        expect(publicBytes).not.toContain(encodeURIComponent(sentinel))
      }
    }
  } finally {
    await fixture.close()
    await provider.close()
    await apns.close()
  }
}
