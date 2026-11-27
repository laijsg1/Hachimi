import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord } from './session-updates.ts'

const bundledProfile = new URL('../../../../deploy/hachimi-workbench.md', import.meta.url)
const profileSettings = {
  excludeDefaultComponents: 'false',
  inheritMcp: 'true',
  inheritCustomizations: 'false',
  commandExecutionPolicy: '"sandbox"',
}
const profileTools = [
  'read_file', 'list_dir', 'grep_search', 'find_by_name', 'write_file',
  'edit_file', 'run_command', 'search_web', 'read_url_content',
]

function assertWorkbenchProfile(profile: string) {
  const metadata = /^---\n([\s\S]*?)\n---(?:\n|$)/u.exec(profile.replaceAll('\r\n', '\n'))?.[1] ?? ''
  const lines = metadata.split('\n')
  for (const [key, value] of Object.entries(profileSettings)) {
    const fields = lines.filter((line) => line.startsWith(key + ':'))
    if (fields.length !== 1 || fields[0] !== key + ': ' + value) {
      throw new Error('Expected hachimi-workbench profile setting ' + key + ': ' + value)
    }
  }
  const tools = metadata.match(/^tools:[^\n]*(?:\n[ \t]+[^\n]*)*/gmu)
  const expectedTools = ['tools:', ...profileTools.map((tool) => '  - ' + tool)].join('\n')
  if (tools?.length !== 1 || tools[0] !== expectedTools) {
    throw new Error('Expected the canonical hachimi-workbench tool list')
  }
}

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
  assertWorkbenchProfile(profile)
  await mkdir(agents, { recursive: true, mode: 0o700 })
  await chmod(agents, 0o700)
  await writePrivateFile(join(agents, 'hachimi-workbench.md'), profile)
  if (settings.toolPermission !== 'proceed-in-sandbox') {
    await mkdir(cli, { recursive: true, mode: 0o700 })
    await writePrivateFile(path, JSON.stringify({ ...settings, toolPermission: 'proceed-in-sandbox' }, null, 2) + '\n')
  }
}
