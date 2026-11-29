import { mkdir, readFile, readlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { uploadedAttachmentSchema, v2CapabilitiesSchema } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { readWorkbenchPromptBody } from '../../../apps/server/src/acp/local-profile.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 7000 }

it('provisions and runs local ACP with two slots, attachments and durable unknown receipts', async () => {
  const fixture = await workbenchFixture()
  try {
    const { root, gateDir, executable, environment } = fixture.isolation
    const home = join(root, 'agy-home')
    const settingsDir = join(home, '.gemini/antigravity-cli')
    await mkdir(settingsDir, { recursive: true })
    const settings = join(settingsDir, 'settings.json')
    await writeFile(settings, JSON.stringify({ toolPermission: 'ask', ui: { theme: 'dark' } }))
    const scenarioPath = join(root, 'local-scenario.json')
    const dumpPath = join(root, 'local-dump.json')
    await writeFile(executable, '#!' + process.execPath + '\nObject.assign(process.env, ' + JSON.stringify({
      FAKE_AGY_SCENARIO: scenarioPath, FAKE_AGY_DUMP: dumpPath, FAKE_AGY_GATE_DIR: gateDir, FAKE_AGY_WIRE_LOG: dumpPath + '.wire',
    }) + ')\nimport(' + JSON.stringify(new URL('../../fake-agy/src/main.ts', import.meta.url).href) + ')\n')
    await writeFile(scenarioPath, JSON.stringify({ steps: [], variants: [
      { startsWith: 'local attachment', steps: [
        { type: 'assert_blocks', image: 0, embeddedText: 1 }, gate('local-first'), chunk('Local attachment processed'),
      ] },
      { startsWith: 'local operation', steps: [
        { type: 'permission', toolCall: { toolCallId: 'local-command', kind: 'execute' },
          options: [{ kind: 'allow_always', name: 'Allow for this session', optionId: 'local-session-allow' }],
          expect: { outcome: 'selected', optionId: 'local-session-allow' } },
        { type: 'effect', name: 'local-dispatch' }, gate('local-second'),
      ] },
    ] }))
    const options = {
      localMode: true, isolated: false, fakeAgy: undefined, localAgyHome: home, requireAgyProfile: true, heartbeat: false,
    } as const
    await fixture.start(undefined, options)
    const profile = '.gemini/config/agents/hachimi-workbench.md'
    const scopedHome = join(root, 'workbench-home')
    expect(await readlink(join(scopedHome, '.gemini/antigravity-cli'))).toBe(settingsDir)
    expect(await readFile(join(scopedHome, '.gemini/config/hooks.json'), 'utf8')).toContain('hachimi-workbench-gate.mjs')
    await expect(readFile(join(home, '.gemini/config/hooks.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(home, profile), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(scopedHome, profile), 'utf8')).toMatch(/^commandExecutionPolicy: "sandbox"$/mu)
    await expect(readFile(join(environment.HOME, profile))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ toolPermission: 'proceed-in-sandbox', ui: { theme: 'dark' } })
    const capabilities = v2CapabilitiesSchema.parse(await (await fixture.api('v2/capabilities')).json())
    expect(capabilities).toMatchObject({ physicalWorkerSlots: 2, attachmentsEnabled: true })
    const form = new FormData()
    form.append('file', new File(['Local test input'], 'local-note.md', { type: 'text/markdown' }))
    const uploaded = await fetch(fixture.url() + '/api/attachments', { method: 'POST', headers: fixture.headers, body: form })
    expect(uploaded.status).toBe(200)
    const attachment = uploadedAttachmentSchema.parse(await uploaded.json())
    const first = await fixture.send('local-first', 'local attachment', [attachment.id])
    await expect.poll(async () => ({
      reached: await fixture.reached('local-first'), task: await fixture.workerFor(first.turn.id),
    }), poll).toMatchObject({ reached: true, task: { executionStatus: 'running' } })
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
    await expect.poll(() => fixture.reached('local-second'), poll).toBe(true)
    await fixture.release('local-first')
    await expect.poll(async () => (await fixture.workerFor(first.turn.id)).executionStatus, poll).toBe('completed')
    const wire = await readFile(dumpPath + '.wire', 'utf8')
    const sessions = wire.trim().split('\n').map((line) => JSON.parse(JSON.parse(line).line))
      .filter((frame) => frame.method === 'session/new' && dirname(frame.params.cwd) === join(fixture.isolation.workspace, 'reports'))
    expect(sessions).toHaveLength(2)
    const append = await readWorkbenchPromptBody()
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
    expect(await readFile(dumpPath + '.effects', 'utf8')).toBe('local-dispatch\n')
  } finally {
    await fixture.close()
  }
}, 20000)
