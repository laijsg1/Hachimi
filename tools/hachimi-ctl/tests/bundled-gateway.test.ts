import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { v2CapabilitiesSchema } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { runIsolatedCommand } from '../src/isolated-process.ts'
import { workbenchFixture } from './support/workbench.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const entry = new URL('../../../apps/desktop/dist/gateway/apps/server/src/http/main.mjs', import.meta.url)
const scenario = new URL('../fixtures/browser-timeline.json', import.meta.url)
const fakeAgy = new URL('../../fake-agy/src/main.ts', import.meta.url)

it('starts the bundled desktop gateway, provisions local ACP, seals a report and shuts down', async () => {
  await access(entry).catch(async (error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    const build = await runIsolatedCommand('pnpm', ['build:desktop-gateway'], { cwd: root, env: process.env })
    if (build.exitCode !== 0) throw new Error(build.errors || build.output)
    await access(entry)
  })
  const fixture = await workbenchFixture()
  try {
    const { executable, workspace, root: scratch } = fixture.isolation
    const home = join(scratch, 'local-agy-home')
    await writeFile(executable, '#!' + process.execPath + '\nprocess.env.FAKE_AGY_SCENARIO = '
      + JSON.stringify(fileURLToPath(scenario)) + '\nawait import(' + JSON.stringify(fakeAgy.href) + ')\n')
    const instance = await fixture.start(undefined, {
      serverEntry: entry, isolated: false, fakeAgy: undefined, localMode: true,
      localAgyHome: home, requireAgyProfile: true, heartbeat: false,
    })

    expect(instance.ready).toEqual({ host: '127.0.0.1', port: instance.port })
    const health = await fetch(instance.url + '/health')
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok' })
    expect(await readFile(join(home, '.gemini/config/agents/hachimi-workbench.md'), 'utf8'))
      .toBe(await readFile(join(root, 'deploy/hachimi-workbench.md'), 'utf8'))
    const bundledDeploy = new URL('../../../apps/desktop/dist/gateway/deploy/', import.meta.url)
    for (const gate of ['hachimi-router-gate.mjs', 'hachimi-workbench-gate.mjs']) {
      expect(await readFile(new URL(gate, bundledDeploy), 'utf8')).toBe(await readFile(join(root, 'deploy', gate), 'utf8'))
    }
    expect(await readFile(join(scratch, 'workbench-home/.gemini/config/hooks.json'), 'utf8')).toContain(fileURLToPath(new URL('hachimi-workbench-gate.mjs', bundledDeploy)))
    expect(JSON.parse(await readFile(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')))
      .toMatchObject({ toolPermission: 'proceed-in-sandbox' })
    const capabilities = await fixture.api('v2/capabilities')
    expect(capabilities.status).toBe(200)
    expect(v2CapabilitiesSchema.parse(await capabilities.json())).toMatchObject({ attachmentsEnabled: true, physicalWorkerSlots: 2 })

    const { turn } = await fixture.send('bundled-report', '生成调研报告')
    await expect.poll(async () => (await fixture.workerFor(turn.id)).executionStatus, { timeout: 8000 }).toBe('completed')
    const worker = await fixture.workerFor(turn.id)
    const result = (await fixture.bootstrap()).tailMessages.find((message) => message.kind === 'worker_result' && message.turnId === worker.id)
    expect(result?.attachments).toHaveLength(1)
    const report = result?.attachments[0]
    if (!report) throw new Error('Sealed report is missing')
    expect(report).toMatchObject({ name: 'summary.md', url: '/api/attachments/' + report.id })
    expect(result?.text).toContain('(' + report.url + ')')
    const bytes = await readFile(join(workspace, 'reports', worker.id, report.name))
    expect(bytes.toString('utf8')).toBe('# 调研报告\n\n- 已核对两份资料。\n')
    expect((await fetch(instance.url + report.url)).status).toBe(401)
    const download = await fetch(instance.url + report.url, { headers: fixture.headers })
    expect(download.status).toBe(200)
    expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes)

    await instance.stop('SIGTERM', 5000)
    expect(await instance.exited).toEqual({ code: 0, signal: null })
  } finally {
    await fixture.close()
  }
}, 30000)
