import { cp, mkdir, realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('../..', import.meta.url))
const output = fileURLToPath(new URL('./dist/gateway/', import.meta.url))

await build({
  root,
  configFile: false,
  ssr: { noExternal: true },
  build: {
    ssr: true,
    outDir: output,
    emptyOutDir: true,
    target: 'node24',
    minify: false,
    rolldownOptions: {
      input: ['apps/server/src/http/main.ts', 'apps/server/src/desktop-daemon/cli.ts'],
      external: ['bufferutil', 'utf-8-validate', 'playwright-core'],
      output: {
        preserveModules: true,
        entryFileNames: ({ name }) => name.replaceAll('node_modules/', 'dependencies/').replaceAll('.pnpm/', '') + '.mjs',
      },
    },
  },
})
await cp(new URL('../server/src/proactive/templates/', import.meta.url),
  new URL('./dist/gateway/apps/server/src/proactive/templates/', import.meta.url), { recursive: true })
await mkdir(new URL('./dist/gateway/deploy/', import.meta.url), { recursive: true })
for (const profile of ['hachimi-workbench.md', 'hachimi-router.md', 'hachimi-workbench-gate.mjs', 'hachimi-router-gate.mjs']) {
  await cp(new URL('../../deploy/' + profile, import.meta.url), new URL('./dist/gateway/deploy/' + profile, import.meta.url))
}

for (const name of ['package-vps-source.sh', 'provision-vps-remote.sh']) {
  await cp(new URL('../../deploy/' + name, import.meta.url), new URL('./dist/gateway/deploy/' + name, import.meta.url))
}
const playwrightCoreDir = await realpath(new URL('../server/node_modules/playwright-core', import.meta.url))
await cp(playwrightCoreDir, new URL('./dist/gateway/node_modules/playwright-core', import.meta.url), { recursive: true })
