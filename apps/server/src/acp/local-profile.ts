import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord } from './session-updates.ts'

const bundledProfile = new URL('../../../../deploy/hachimi-workbench.md', import.meta.url)

async function writePrivateFile(path: string, data: string) {
  const temporary = path + '.' + randomUUID()
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function ensureLocalAgyProfile(homeDir: string, profileSourcePath?: string) {
  const agents = join(homeDir, '.gemini', 'config', 'agents')
  const cli = join(homeDir, '.gemini', 'antigravity-cli')
  const path = join(cli, 'settings.json')
  const [profile, existing] = await Promise.all([
    readFile(profileSourcePath ?? bundledProfile, 'utf8'),
    readFile(path, 'utf8').catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '{}'
      throw error
    }),
  ])
  const settings: unknown = JSON.parse(existing)
  if (!isRecord(settings)) throw new Error('Invalid agy settings')
  await mkdir(agents, { recursive: true, mode: 0o700 })
  await chmod(agents, 0o700)
  await writePrivateFile(join(agents, 'hachimi-workbench.md'), profile)
  if (settings.toolPermission !== 'proceed-in-sandbox') {
    await mkdir(cli, { recursive: true, mode: 0o700 })
    await writePrivateFile(path, JSON.stringify({ ...settings, toolPermission: 'proceed-in-sandbox' }, null, 2) + '\n')
  }
}
