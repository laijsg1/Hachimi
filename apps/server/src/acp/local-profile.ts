import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { supportedLocales } from '@hachimi/protocol'
import type { SupportedLocale } from '@hachimi/protocol'
import { copyRouterToken, ensureMacLibraryLinks, routerTokenName } from './router-credentials.ts'
import { toolHooksConfig } from './tool-hooks.ts'
import { isRecord } from './session-updates.ts'

const bundledProfile = new URL('../../../../deploy/hachimi-workbench.md', import.meta.url)
const workbenchGate = new URL('../../../../deploy/hachimi-workbench-gate.mjs', import.meta.url)
const frontmatter = /^---\n([\s\S]*?)\n---(?:\n|$)/u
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
  const metadata = frontmatter.exec(profile.replaceAll('\r\n', '\n'))?.[1] ?? ''
  const lines = metadata.split('\n')
  if (lines.filter((line) => line.startsWith('name:')).join('') !== 'name: hachimi-workbench') {
    throw new Error('Expected the hachimi-workbench profile name')
  }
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

async function writePrivateFile(path: string, data: string, mode = 0o600) {
  const temporary = path + '.' + randomUUID()
  try {
    await writeFile(temporary, data, { flag: 'wx', mode })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function readWorkbenchProfile(profileSourcePath?: string) {
  const profile = await readFile(profileSourcePath ?? bundledProfile, 'utf8')
  assertWorkbenchProfile(profile)
  return profile
}

export async function readWorkbenchPromptBody(profileSourcePath?: string) {
  const profile = await readWorkbenchProfile(profileSourcePath)
  return profile.replaceAll('\r\n', '\n').replace(frontmatter, '').trim()
}

export function formatWorkbenchSystemPrompt(baseBody: string, locale?: SupportedLocale): string {
  if (!locale) return baseBody
  const language = locale === 'en' ? 'English (en)' : 'Simplified Chinese (zh-CN)'
  return `${baseBody}\n\nCurrent user UI language: ${language}. Reply in the user's language unless they ask for another language.`
}

export function formatLocaleChangeNotice(locale: SupportedLocale): string {
  return locale === 'en'
    ? 'The user has switched the UI language to English (en). Please reply in English from now on unless the user asks for another language.'
    : '用户已将界面语言切换为简体中文（zh-CN）。接下来请使用简体中文回复，除非用户明确要求使用其他语言。'
}

export function isAllowedWorkbenchSystemPrompt(candidate: string | undefined, baseBody: string): boolean {
  if (candidate === baseBody) return true
  return supportedLocales.some((locale) => candidate === formatWorkbenchSystemPrompt(baseBody, locale))
}

function mergeWorkerCliSettings(existingRaw?: string) {
  let parsed: Record<string, unknown> = {}
  if (existingRaw !== undefined) {
    try {
      const candidate: unknown = JSON.parse(existingRaw)
      if (isRecord(candidate)) parsed = { ...candidate }
    } catch { /* Replace unreadable managed workbench settings cleanly. */ }
  }
  const existingPermissions = isRecord(parsed.permissions) ? { ...parsed.permissions } : {}
  const existingAllow = Array.isArray(existingPermissions.allow)
    ? existingPermissions.allow.filter((item): item is string => typeof item === 'string')
    : []
  const allow = existingAllow.includes('read_url(*)') ? existingAllow : [...existingAllow, 'read_url(*)']
  return JSON.stringify({
    ...parsed,
    toolPermission: 'proceed-in-sandbox',
    permissions: { ...existingPermissions, allow },
  }) + '\n'
}

export async function ensureLocalAgyProfile(homeDir: string) {
  const cli = join(homeDir, '.gemini', 'antigravity-cli')
  const path = join(cli, 'settings.json')
  const existing = await readFile(path, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '{}'
    throw error
  })
  const settings: unknown = JSON.parse(existing)
  if (!isRecord(settings)) throw new Error('Invalid agy settings')
  if (settings.toolPermission !== 'proceed-in-sandbox') {
    await mkdir(cli, { recursive: true, mode: 0o700 })
    await writePrivateFile(path, JSON.stringify({ ...settings, toolPermission: 'proceed-in-sandbox' }, null, 2) + '\n')
  }
}

export async function ensureLocalWorkbenchHome(dataDir: string, sourceHome: string, profileSourcePath?: string) {
  const profile = await readWorkbenchProfile(profileSourcePath)
  const gate = await realpath(fileURLToPath(workbenchGate))
  const home = join(await realpath(dataDir), 'workbench-home')
  const gemini = join(home, '.gemini')
  const config = join(gemini, 'config')
  const agents = join(config, 'agents')
  for (const directory of [home, gemini, config, agents]) {
    await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    })
    if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid Workbench HOME directory')
  }
  const cli = join(gemini, 'antigravity-cli')
  const shared = join(await realpath(sourceHome), '.gemini', 'antigravity-cli')
  const existing = await lstat(cli).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  })
  if (existing?.isSymbolicLink()) await unlink(cli)
  await mkdir(cli, { recursive: true, mode: 0o700 })
  if (await realpath(cli) !== cli) throw new Error('Invalid Workbench credential directory')
  const settingsPath = join(cli, 'settings.json')
  const existingSettings = await readFile(settingsPath, 'utf8').catch(() => undefined)
  await writePrivateFile(settingsPath, mergeWorkerCliSettings(existingSettings), 0o400)
  await copyRouterToken(join(shared, routerTokenName), join(cli, routerTokenName), 0o400).catch(async (error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    await rm(join(cli, routerTokenName), { force: true })
  })
  await ensureMacLibraryLinks(home, sourceHome)
  await Promise.all([
    writePrivateFile(join(agents, 'hachimi-workbench.md'), profile, 0o400),
    writePrivateFile(join(config, 'hooks.json'), toolHooksConfig(await realpath(process.execPath), gate), 0o400),
  ])
  return home
}
