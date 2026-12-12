import { existsSync } from 'node:fs'
import { copyFile, mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agyCliDir, copyRouterToken, ensureMacLibraryLinks, routerTokenName } from './router-credentials.ts'
import { makeProviderLibraryPrivate } from './session-cache-home.ts'
import { toolHooksConfig } from './tool-hooks.ts'

export const workerProfilePath = fileURLToPath(new URL('../../../../deploy/hachimi-workbench.md', import.meta.url))
export const workerGatePath = fileURLToPath(new URL('../../../../deploy/hachimi-workbench-gate.mjs', import.meta.url))

export async function prepareWorkerHome(home: string, credentialHome?: string) {
  const agents = join(home, '.gemini', 'config', 'agents')
  const sandboxProfiles = join(home, '.gemini', 'sandbox', 'profiles')
  const cli = agyCliDir(home)
  await Promise.all([
    mkdir(agents, { recursive: true, mode: 0o700 }),
    mkdir(sandboxProfiles, { recursive: true, mode: 0o700 }),
    makeProviderLibraryPrivate(home),
  ])
  const token = credentialHome && join(agyCliDir(await realpath(credentialHome)), routerTokenName)
  await Promise.all([
    copyFile(workerProfilePath, join(agents, 'hachimi-workbench.md')),
    writeFile(join(home, '.gemini', 'config', 'hooks.json'), toolHooksConfig(await realpath(process.execPath), await realpath(workerGatePath)), { flag: 'wx', mode: 0o400 }),
    writeFile(join(cli, 'settings.json'), JSON.stringify({ toolPermission: 'proceed-in-sandbox', permissions: { allow: ['read_url(*)'] } }) + '\n', { flag: 'wx', mode: 0o400 }),
    ...(credentialHome ? [ensureMacLibraryLinks(home, credentialHome)] : []),
    ...(token && existsSync(token) ? [copyRouterToken(token, join(cli, routerTokenName), 0o400)] : []),
  ])
}
