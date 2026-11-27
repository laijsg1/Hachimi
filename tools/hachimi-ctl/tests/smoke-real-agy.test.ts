import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { createIsolation, runIsolatedCommand } from '../src/isolated-process.ts'

it('checks sandbox, web tool and a sealed workbench report with the real gateway and fake ACP', async () => {
  const isolation = await createIsolation()
  try {
    const fake = new URL('./support/smoke-agy-fixture.ts', import.meta.url)
    await writeFile(isolation.executable, '#!' + process.execPath + '\nprocess.env.HACHIMI_SMOKE_FIXTURE_WORKSPACE = '
      + JSON.stringify(isolation.workspace) + '\nawait import(' + JSON.stringify(fake.href) + ')\n')
    const agyHome = join(isolation.root, 'workbench-agy-home')
    const result = await runIsolatedCommand(process.execPath, [
      '--import', fileURLToPath(new URL('./support/smoke-fetch-fixture.ts', import.meta.url)),
      fileURLToPath(new URL('../src/smoke-real-agy.ts', import.meta.url)),
    ], { env: {
      ...isolation.environment, HACHIMI_AGY: isolation.executable, HACHIMI_WORKSPACE: isolation.workspace,
      HACHIMI_AGY_HOME: agyHome, HACHIMI_SMOKE_MODEL: 'gemini-3.8-flash', FAKE_AGY_REQUIRE_PROFILE: '1',
    } })
    expect(result.errors).toBe('')
    expect(result.output.split('\n')).toHaveLength(1)
    expect(JSON.parse(result.output)).toEqual({
      version: '1.5.18', cliSandbox: true, acpMode: 'accept-edits', modelId: 'gemini-3.8-flash',
      sandbox: 'canary_blocked', workspaceWrite: true, workspaceWriteMethod: 'write_file',
      webToolCompleted: true, reportValidated: true, gatewayWorkbenchCompleted: true,
      permissionRequests: 0, stopReason: 'end_turn', stage: 'complete', passed: true, errorCode: null, detail: null,
    })
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(await readFile(join(agyHome, '.gemini/antigravity-cli/settings.json'), 'utf8')))
      .toEqual({ toolPermission: 'proceed-in-sandbox' })
    expect(await readdir(isolation.workspace)).toEqual([])
    expect(await readdir(join(isolation.environment.HOME, '.config'))).toEqual([])
  } finally {
    await isolation.cleanup()
  }
}, 20000)
