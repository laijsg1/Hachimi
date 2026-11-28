import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { createIsolation, runIsolatedCommand } from '../src/isolated-process.ts'

const smokeEntry = fileURLToPath(new URL('../src/smoke-real-agy.ts', import.meta.url))

it('skips real smoke by default without invoking agy', async () => {
  const isolation = await createIsolation()
  try {
    const result = await runIsolatedCommand(process.execPath, [smokeEntry], { env: isolation.environment })
    expect(result.exitCode).toBe(0)
    expect(result.errors).toBe('')
    expect(result.output).toBe('{"skipped":true,"reason":"Set HACHIMI_RUN_REAL_SMOKE=1 to run real agy smoke"}')
  } finally {
    await isolation.cleanup()
  }
})

it.each([
  { description: 'verifies multimodal files, report versions and memory', stale: false },
  { description: 'fails if the follow-up report uses the old release line', stale: true },
])('$description with the real gateway and fake ACP', async ({ stale }) => {
  const isolation = await createIsolation()
  try {
    const fake = new URL('./support/smoke-agy-fixture.ts', import.meta.url)
    await writeFile(isolation.executable, '#!' + process.execPath + '\nprocess.env.HACHIMI_SMOKE_FIXTURE_WORKSPACE = '
      + JSON.stringify(isolation.workspace) + '\nprocess.env.FAKE_AGY_STALE_REPORT = '
      + JSON.stringify(stale ? '1' : '0') + '\nawait import(' + JSON.stringify(fake.href) + ')\n')
    const agyHome = join(isolation.root, 'workbench-agy-home')
    const result = await runIsolatedCommand(process.execPath, [
      '--import', fileURLToPath(new URL('./support/smoke-fetch-fixture.ts', import.meta.url)),
      smokeEntry,
    ], { env: {
      ...isolation.environment, HACHIMI_AGY: isolation.executable, HACHIMI_WORKSPACE: isolation.workspace,
      HACHIMI_AGY_HOME: agyHome, HACHIMI_RUN_REAL_SMOKE: '1', HACHIMI_SMOKE_MODEL: 'gemini-3.8-flash', FAKE_AGY_REQUIRE_PROFILE: '1',
    } })
    expect(result.errors).toBe('')
    expect(result.output.split('\n')).toHaveLength(1)
    expect(JSON.parse(result.output)).toEqual({
      version: '1.5.18', cliSandbox: true, acpMode: 'accept-edits', modelId: 'gemini-3.8-flash',
      sandbox: 'canary_blocked', workspaceWrite: true, workspaceWriteMethod: 'write_file',
      webToolCompleted: true, reportValidated: true, gatewayWorkbenchCompleted: !stale,
      multimodalAttachmentVerified: !stale, reportVersioningVerified: !stale, memoryRevisionVerified: !stale,
      permissionRequests: 0, stopReason: 'end_turn', stage: stale ? 'gateway_workbench' : 'complete', passed: !stale,
      errorCode: stale ? 'smoke_failed' : null, detail: stale ? 'Smoke failed during gateway_workbench' : null,
    })
    expect(result.exitCode).toBe(stale ? 1 : 0)
    expect(JSON.parse(await readFile(join(agyHome, '.gemini/antigravity-cli/settings.json'), 'utf8')))
      .toEqual({ toolPermission: 'proceed-in-sandbox' })
    expect(await readdir(isolation.workspace)).toEqual([])
    expect(await readdir(join(isolation.environment.HOME, '.config'))).toEqual([])
  } finally {
    await isolation.cleanup()
  }
}, 20000)
