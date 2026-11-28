import { realpath } from 'node:fs/promises'
import { launchAcpProcess } from '../../../../apps/server/src/acp/process-launcher.ts'
import { prepareRouterCwd } from '../../../../apps/server/src/acp/router-profile.ts'
import { routerArgs } from '../../../../apps/server/src/acp/scoped-router.ts'
import { createRouterCoordServer } from '../../../../apps/server/src/services/router-coord-server.ts'
import { runRealSmoke } from '../../src/smoke-real-agy.ts'
import { smokeRouterIsolation } from '../../src/smoke-router-isolation.ts'

await runRealSmoke((options) => smokeRouterIsolation({
  ...options,
  async prepare({ directory, executable, observe }) {
    const cwd = await prepareRouterCwd(await realpath(directory))
    const coord = await createRouterCoordServer({ observe })
    return {
      coord, fingerprint: 'synthetic',
      boundary: {
        cwd, port: coord.port, fingerprint: 'synthetic', available: () => true,
        async launch(signal) {
          signal.throwIfAborted()
          return launchAcpProcess({ executable, cwd, args: routerArgs, home: process.env.HOME, environment: {
            HOME: process.env.HOME, FAKE_AGY_REQUIRE_PROFILE: '1', PATH: process.env.PATH,
          } }, true)
        },
        async cleanup() {},
      },
    }
  },
}))
