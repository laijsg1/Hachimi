import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from 'vitest'
import { ambientResponseSchema, composioAccountSchema, mcpAppSchema, primaryMessageResponseSchema } from '@hachimi/protocol'
import { openDatabase } from '../../../../apps/server/src/db/database.ts'
import { ambientCanaries, ambientMail, answerA, attackUrls, paperId, privatePhrase, publicQuery, questionB } from './ambient-data.ts'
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
    const launch = { ...options, onOutput: (chunk: string) => { output += chunk } }
    await fixture.start({ steps: [], variants: [{
      channel: 'worker', startsWith: 'exercise connector', steps: [{
        type: 'mcp_call', server: 'hachimi', name: 'read_record', expect: projectedRead, capture: true,
      }],
    }] }, launch)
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
    provider.ambient.messages = [ambientMail(now + 1000)]
    await request('ambient/sources/' + invitation.id, 'PATCH', { grantGeneration: invitation.grantGeneration, action: 'approve' }, 204)
    await advance(3000)
    await expect.poll(async () => (await state()).watches.length, wait).toBe(1)
    const pending = (await state()).watches[0]!
    expect(pending).toMatchObject({ entityId: paperId, approvalStatus: 'pending_approval', resolvedPublicQuery: publicQuery })
    expect(provider.publicRequests).toEqual([])
    const [read] = provider.requests.filter(({ path }) => path.endsWith('/GMAIL_FETCH_EMAILS'))
    expect(JSON.parse(read!.body)).toMatchObject({ version: '20251103_00', arguments: {
      query: expect.stringMatching(/^in:sent after:\d+ before:\d+$/u), max_results: 20,
    } })
    await request('ambient/watches/' + pending.id, 'POST', { resolvedPublicQuery: publicQuery + '&extra=altered' }, 409)
    expect(provider.publicRequests).toEqual([])
    await request('ambient/watches/' + pending.id, 'POST', { resolvedPublicQuery: publicQuery }, 204)
    expect((await state()).watches[0]).toMatchObject({ approvalStatus: 'approved', status: 'watching' })
    const notices = async () => (await fixture.bootstrap()).tailMessages.filter(({ text }) => text.startsWith('关注雷达 ·'))
    await expect.poll(() => provider.publicRequests.length, wait).toBe(1)
    expect(await notices()).toEqual([])
    await expect.poll(async () => (await state()).watches[0]?.lastCheckedAtMs, wait).toBe(now)
    await advance(checkInterval)
    await expect.poll(() => provider.publicRequests.length, wait).toBe(2)
    expect(await notices()).toEqual([])
    await expect.poll(async () => (await state()).watches[0]?.lastCheckedAtMs, wait).toBe(now)
    provider.ambient.version = 2
    await advance(checkInterval)
    await expect.poll(async () => (await notices()).length, wait).toBe(1)
    const [message] = await notices()
    expect(message!.text).toContain(answerA)
    expect(message!.text).toContain(questionB + '\n   本次更新未找到该问题的新增答案。')
    await expect.poll(() => JSON.stringify(apns.requests), wait).toContain('关注雷达有新进展')
    expect(JSON.stringify(apns.requests)).not.toContain(questionB)
    expect(JSON.stringify(apns.requests)).not.toContain(answerA)
    expect(provider.publicRequests).toEqual(Array.from({ length: 3 }, () => ({
      path: '/api/query?id_list=' + paperId, body: '', key: '', authorization: undefined, session: undefined,
    })))
    expect(JSON.stringify(provider.publicRequests)).not.toContain(privatePhrase)
    for (const address of attackUrls) expect(JSON.stringify(provider.requests)).not.toContain(address)
    const followUp = primaryMessageResponseSchema.parse(await request('primary/messages', 'POST',
      { localId: 'ambient-follow-up', text: '继续跟进问题 B', replyToMessageId: message!.id }))
    expect(followUp.message.replyTo?.id).toBe(message!.id)

    using db = openDatabase(database)
    expect(db.prepare('SELECT count(*) AS total FROM ambient_spill').get()?.total).toBe(1)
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
    expect(wire.toString()).toContain('agent_message_chunk')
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
    for (const [surface, values] of Object.entries(artifacts)) {
      for (const value of values) {
        for (const sentinel of [canary, sampleKey, ...ambientCanaries]) expect(Buffer.from(value).includes(sentinel), surface).toBe(false)
      }
    }

    provider.ambient.redirect = true
    await fixture.start(undefined, launch)
    const sent = apns.requests.length
    await advance(checkInterval + sourceInterval)
    await expect.poll(() => provider.publicRequests.length, wait).toBe(4)
    await expect.poll(() => output, wait).toContain('ambient:public_query_failed')
    expect(provider.publicRequests.some(({ path }) => path.startsWith('/never-public'))).toBe(false)
    expect(await notices()).toHaveLength(1)
    expect(apns.requests.slice(sent).some(({ payload }) => JSON.stringify(payload).includes('关注雷达'))).toBe(false)
  } finally {
    await fixture.close()
    await provider.close()
    await apns.close()
  }
}
