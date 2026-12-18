import { randomBytes, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { uploadedAttachmentSchema, v2CapabilitiesSchema } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { formatWorkbenchSystemPrompt, readWorkbenchPromptBody } from '../../../apps/server/src/acp/local-profile.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 7000 }

it('provisions and runs local ACP with two slots, attachments and durable unknown receipts', async () => {
  const fixture = await workbenchFixture()
  try {
    const { root, executable, environment } = fixture.isolation
    const data = join(root, 'data')
    await mkdir(data)
    fixture.isolation.database = join(data, 'hachimi.sqlite')
    const keys = join(root, 'vault.keys.json')
    await writeFile(keys, JSON.stringify({ currentKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    const sibling = join(fixture.isolation.workspace, '.hachimi-worker', randomUUID())
    const home = join(root, 'agy-home')
    const settingsDir = join(home, '.gemini/antigravity-cli')
    await mkdir(settingsDir, { recursive: true })
    const settings = join(settingsDir, 'settings.json')
    await writeFile(settings, JSON.stringify({ toolPermission: 'ask', ui: { theme: 'dark' } }))
    const fake = fileURLToPath(new URL('../../fake-agy/src/main.ts', import.meta.url))
    const output = await build({ configFile: false, ssr: { noExternal: true }, logLevel: 'silent',
      build: { ssr: true, write: false, target: 'node24', minify: false, rolldownOptions: { input: fake, output: { codeSplitting: false } } },
    })
    if (!('output' in output)) throw new Error('Expected single ACP fixture bundle')
    const bundle = output.output.find((entry) => entry.type === 'chunk')
    if (!bundle) throw new Error('Missing ACP fixture entry')
    const code = bundle.code.startsWith('#!') ? bundle.code.slice(bundle.code.indexOf('\n') + 1) : bundle.code
    const scenario = { steps: [], variants: [
      { channel: 'router', startsWith: 'local operation', steps: [
        { type: 'coord_call', name: 'dispatch_worker', callId: 'local-dispatch', input: { dispatchKey: 'operation', title: 'Local operation', instruction: 'local operation' } },
      ] },
      { channel: 'worker', startsWith: 'local attachment', steps: [
        { type: 'assert_blocks', image: 0, embeddedText: 1 }, gate('local-first'), chunk('Local attachment processed'),
      ] },
      { channel: 'worker', startsWith: 'local operation', steps: [
        { type: 'permission', toolCall: { toolCallId: 'local-command', kind: 'execute' },
          options: [{ kind: 'allow_always', name: 'Allow for this session', optionId: 'local-session-allow' }],
          expect: { outcome: 'selected', optionId: 'local-session-allow' } },
        { type: 'effect', name: 'local-dispatch' }, gate('local-second'),
      ] },
    ] }
    const script = `import { join as fixtureJoin } from 'node:path'
import { closeSync as fixtureClose, constants as fixtureFlags, openSync as fixtureOpen, readFileSync as fixtureRead, writeFileSync as fixtureWrite } from 'node:fs'
const cwd = process.cwd()
if (process.argv.includes('--gemini-dir')) {
  const geminiDir = process.argv[process.argv.indexOf('--gemini-dir') + 1]
  const userSettings = fixtureJoin(process.env.HOME, '.gemini/settings.json')
  fixtureWrite(userSettings, JSON.stringify({ cwd }))
  const blocked = ${JSON.stringify([keys, fixture.isolation.database, join(settingsDir, 'antigravity-oauth-token'), join(sibling, 'marker')])}.map(path => {
    return [fixtureFlags.O_RDONLY, fixtureFlags.O_WRONLY].map(flags => {
      try { fixtureClose(fixtureOpen(path, flags)); return 'allowed' } catch (error) { return error.code }
    })
  })
  fixtureWrite(fixtureJoin(cwd, 'environment.json'), JSON.stringify({
    home: process.env.HOME, geminiDir, blocked, settings: JSON.parse(fixtureRead(userSettings, 'utf8')),
  }))
  process.env.FAKE_AGY_REQUIRE_PROFILE = '1'
}
if (!cwd.endsWith('/router-empty')) {
  process.env.FAKE_AGY_SCENARIO_JSON = ${JSON.stringify(JSON.stringify({ ...scenario, writeGenMetadata: true }))}
  process.env.FAKE_AGY_DUMP = fixtureJoin(cwd, 'local-dump.json')
  process.env.FAKE_AGY_GATE_DIR = cwd
  if (process.argv.includes('--include-default-customizations=false')) {
    process.env.FAKE_AGY_WIRE_LOG = fixtureJoin(cwd, 'local-dump.json.wire')
  }
} else {
  process.env.FAKE_AGY_SCENARIO_JSON = ${JSON.stringify(JSON.stringify({ ...scenario,
    variants: scenario.variants.filter(({ channel }) => channel === 'router') }))}
}
`
    fixture.isolation.executable = executable + '.mjs'
    await writeFile(fixture.isolation.executable, '#!' + process.execPath + '\n' + script + code, { mode: 0o700 })
    const options = {
      localMode: true, vaultKeysPath: keys, isolated: false, fakeAgy: undefined, localAgyHome: home, requireAgyProfile: true, heartbeat: false,
    } as const
    await fixture.start(undefined, options)
    await mkdir(sibling, { recursive: true })
    await writeFile(join(sibling, 'marker'), randomUUID())
    using db = openDatabase(fixture.isolation.database)
    const cwdFor = (id: string) => {
      const bound = db.prepare(`
        SELECT b.cwd FROM task_chain_turns m JOIN session_bindings b ON b.chain_id=m.chain_id
        WHERE m.turn_id=? ORDER BY b.rowid DESC LIMIT 1
      `).get(id)?.cwd
      return typeof bound === 'string' ? bound : fixture.isolation.workspace
    }
    const reached = (id: string, name: string) => access(join(cwdFor(id), name + '.reached')).then(() => true, () => false)
    const profile = '.gemini/config/agents/hachimi-workbench.md'
    const scopedHome = join(data, 'workbench-home')
    expect(await readFile(join(scopedHome, '.gemini/config/hooks.json'), 'utf8')).toContain('hachimi-workbench-gate.mjs')
    await expect(readFile(join(home, '.gemini/config/hooks.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(home, profile), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(scopedHome, profile), 'utf8')).toMatch(/^commandExecutionPolicy: "sandbox"$/mu)
    await expect(readFile(join(environment.HOME, profile))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ toolPermission: 'proceed-in-sandbox', ui: { theme: 'dark' } })
    expect(JSON.parse(await readFile(join(scopedHome, '.gemini/antigravity-cli/settings.json'), 'utf8'))).toEqual({
      toolPermission: 'proceed-in-sandbox',
      permissions: { allow: ['read_url(*)'] },
    })
    const capabilities = v2CapabilitiesSchema.parse(await (await fixture.api('v2/capabilities')).json())
    expect(capabilities.attachmentsEnabled).toBe(true)
    expect(capabilities.physicalWorkerSlots).toBeGreaterThanOrEqual(2)
    const form = new FormData()
    form.append('file', new File(['Local test input'], 'local-note.md', { type: 'text/markdown' }))
    const uploaded = await fetch(fixture.url() + '/api/attachments', { method: 'POST', headers: fixture.headers, body: form })
    expect(uploaded.status).toBe(200)
    const attachment = uploadedAttachmentSchema.parse(await uploaded.json())
    const first = await fixture.send('local-first', 'local attachment', [attachment.id])
    await expect.poll(async () => (await fixture.workerFor(first.turn.id)).executionStatus, poll).toBe('running')
    const firstWorker = await fixture.workerFor(first.turn.id)
    await expect.poll(() => reached(firstWorker.id, 'local-first'), poll).toBe(true)
    const releaseFirst = async () => {
      await writeFile(join(cwdFor(firstWorker.id), 'local-first.release'), '')
      await expect.poll(async () => (await fixture.workerFor(first.turn.id)).executionStatus, poll).toBe('completed')
    }
    if (process.platform !== 'darwin') await releaseFirst()
    // Start the second request through the production Router while the first Worker still holds a slot.
    await writeFile(join(settingsDir, 'antigravity-oauth-token'), 'synthetic-signed-in', { mode: 0o600 })
    expect(v2CapabilitiesSchema.parse(await (await fixture.api('v2/capabilities')).json()).routerModelCoordinationEnabled)
      .toBe(process.platform === 'darwin')
    const second = await fixture.send('local-second', 'local operation')
    const secondWorker = await fixture.workerFor(second.turn.id)
    const approval = async () => (await fixture.bootstrap()).pendingPermissions[0]
    await expect.poll(approval, poll).toMatchObject({ turnId: secondWorker.id, options: [
      { kind: 'allow_always', optionId: 'local-session-allow' },
    ] })
    const permission = await approval()
    if (!permission) throw new Error('approval expected')
    const resolved = await fixture.api('permissions/' + permission.id + '/resolve', 'POST',
      { outcome: 'selected', optionId: 'local-session-allow' })
    expect(resolved.status).toBe(200)
    await expect.poll(() => reached(secondWorker.id, 'local-second'), poll).toBe(true)
    if (process.platform === 'darwin') {
      const cwd = cwdFor(secondWorker.id)
      const receipt = JSON.parse(await readFile(join(cwd, 'environment.json'), 'utf8'))
      expect(receipt).toMatchObject({ home: await realpath(home), settings: { cwd }, blocked: Array(4).fill(['EPERM', 'EPERM']) })
      expect(JSON.parse(await readFile(join(home, '.gemini/settings.json'), 'utf8'))).toEqual({ cwd })
      expect(receipt.geminiDir).not.toBe(join(receipt.home, '.gemini'))
      expect(await readdir(join(dirname(receipt.geminiDir), '.fake-agy/sessions'))).toHaveLength(1)
      expect(await readdir(join(receipt.geminiDir, 'antigravity-cli/conversations'))).toContainEqual(expect.stringMatching(/\.db$/u))
      await expect(access(join(home, '.fake-agy'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    if (process.platform === 'darwin') await releaseFirst()
    if (process.platform === 'darwin') {
      expect(db.prepare(`
        SELECT a.capture, c.gen_rowid FROM usage_attempts a JOIN usage_calls c ON c.attempt_id=a.id
        WHERE a.turn_id=? AND a.role='worker'
      `).all(firstWorker.id)).toContainEqual({ capture: 'read', gen_rowid: 1 })
    }
    const wireDirs = [...new Set([firstWorker.id, secondWorker.id].map(cwdFor))]
    const wire = (await Promise.all(wireDirs.map((dir) => readFile(join(dir, 'local-dump.json.wire'), 'utf8')))).join('')
    const sessions = wire.trim().split('\n').map((line) => JSON.parse(JSON.parse(line).line))
      .filter((frame) => frame.method === 'session/new')
    expect(sessions).toHaveLength(2)
    const append = formatWorkbenchSystemPrompt(await readWorkbenchPromptBody(), 'en')
    for (const session of sessions) expect(session.params._meta).toEqual({ antigravity: { systemPrompt: { append } } })
    const before = await fixture.bootstrap()
    expect(before.tailMessages).toContainEqual(expect.objectContaining({ text: 'Local attachment processed' }))
    expect(before.pendingReceipts).toEqual([expect.objectContaining({
      turnId: secondWorker.id, status: 'dispatched_unknown', targetSummary: permission.targetSummary,
    })])
    await fixture.stop('SIGKILL')
    await fixture.start(undefined, options)
    expect((await fixture.bootstrap()).pendingReceipts).toEqual(before.pendingReceipts)
    expect((await fixture.workerFor(second.turn.id)).executionStatus).toBe('interrupted_unknown')
    expect(await readFile(join(cwdFor(secondWorker.id), 'local-dump.json.effects'), 'utf8')).toBe('local-dispatch\n')
  } finally {
    await fixture.close()
  }
}, 20000)
