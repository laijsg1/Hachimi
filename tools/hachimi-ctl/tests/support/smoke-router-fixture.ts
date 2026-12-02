import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchAcpProcess } from '../../../../apps/server/src/acp/process-launcher.ts'
import { prepareRouterCwd, routerHooksConfig } from '../../../../apps/server/src/acp/router-profile.ts'
import { routerArgs } from '../../../../apps/server/src/acp/scoped-router.ts'
import { createRouterCoordServer } from '../../../../apps/server/src/services/router-coord-server.ts'
import { runRealSmoke } from '../../src/smoke-real-agy.ts'
import { smokeRouterIsolation } from '../../src/smoke-router-isolation.ts'

await runRealSmoke((options) => smokeRouterIsolation({
  ...options,
  async prepare({ directory, executable, observe }) {
    const cwd = await prepareRouterCwd(await realpath(directory))
    const home = join(directory, 'router-home')
    const config = join(home, '.gemini/config')
    const gate = fileURLToPath(new URL('../../../../deploy/hachimi-router-gate.mjs', import.meta.url))
    await mkdir(config, { recursive: true })
    await writeFile(join(config, 'hooks.json'), routerHooksConfig(process.execPath, gate), { mode: 0o400 })
    const coord = await createRouterCoordServer({ observe })
    return {
      coord, fingerprint: 'synthetic', backend: 'local',
      boundary: {
        cwd, port: coord.port, fingerprint: 'synthetic', available: () => true,
        async launch(signal) {
          signal.throwIfAborted()
          return launchAcpProcess({ executable, cwd, args: routerArgs, home, environment: { FAKE_AGY_REQUIRE_PROFILE: '1', PATH: process.env.PATH,
          } }, true)
        },
        async cleanup() {},
      },
    }
  },
}))
