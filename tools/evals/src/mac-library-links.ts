import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const MAC_LIBRARY_DIRS = ['Keychains', 'Preferences'] as const

const ALLOWED_AGY_CREDENTIAL_FILES = [
  'antigravity-oauth-token',
  'oauth-token',
  'installation_id',
  'settings.json',
] as const

async function ensureSymlink(target: string, linkPath: string, sandboxHome: string): Promise<void> {
  const info = await lstat(linkPath).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (info?.isSymbolicLink()) {
    if ((await readlink(linkPath)) === target) return
  } else if (info) {
    const root = await realpath(sandboxHome)
    const parent = await realpath(dirname(linkPath))
    const rel = relative(root, resolve(parent, basename(linkPath)))
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error('Invalid sandbox symlink path')
    }
    await rm(linkPath, { recursive: true, force: true })
  }
  const temporary = linkPath + '.' + randomUUID()
  await symlink(target, temporary)
  try {
    await rename(temporary, linkPath)
  } finally {
    await rm(temporary, { force: true })
  }
}

/**
 * Symlinks macOS `Library/Keychains` and `Library/Preferences` into an isolated
 * `HOME` / `HACHIMI_AGY_HOME` directory so `agy` does not trigger macOS SecurityAgent
 * keychain modal popups. Mirrors `apps/server/src/acp/router-credentials.ts`.
 * Falls back to `fallbackHome` (default `homedir()`) when `hostSourceHome/Library/<entry>`
 * does not exist.
 */
export async function ensureMacLibraryLinks(
  targetDir: string,
  hostSourceHome: string,
  fallbackHome: string = homedir(),
): Promise<void> {
  if (process.platform !== 'darwin') return
  const resolvedSource = resolve(hostSourceHome)
  const resolvedFallback = resolve(fallbackHome)
  const existing = (await Promise.all(MAC_LIBRARY_DIRS.map(async (entry) => {
    const primary = resolve(resolvedSource, 'Library', entry)
    const primaryInfo = await stat(primary).catch(() => undefined)
    if (primaryInfo?.isDirectory()) return { entry, target: primary }
    if (resolvedFallback !== resolvedSource) {
      const fallback = resolve(resolvedFallback, 'Library', entry)
      const fallbackInfo = await stat(fallback).catch(() => undefined)
      if (fallbackInfo?.isDirectory()) return { entry, target: fallback }
    }
    return undefined
  }))).filter((item): item is { entry: typeof MAC_LIBRARY_DIRS[number]; target: string } => Boolean(item))
  if (!existing.length) return
  const library = join(targetDir, 'Library')
  await mkdir(library, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  })
  if (!(await lstat(library)).isDirectory()) throw new Error('Invalid Library directory')
  await Promise.all(existing.map(({ entry, target }) => ensureSymlink(target, join(library, entry), targetDir)))
}

export async function copyAgyHomeCredentials(
  hostHome: string,
  targetAgyHome: string,
  fallbackHome: string = homedir(),
): Promise<void> {
  const sourceDir = join(hostHome, '.gemini', 'antigravity-cli')
  const targetDir = join(targetAgyHome, '.gemini', 'antigravity-cli')
  await mkdir(targetDir, { recursive: true, mode: 0o700 })
  await chmod(targetDir, 0o700)
  for (const fileName of ALLOWED_AGY_CREDENTIAL_FILES) {
    const src = join(sourceDir, fileName)
    const dst = join(targetDir, fileName)
    try {
      await access(src, constants.R_OK)
      await copyFile(src, dst)
      await chmod(dst, 0o600)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
  }
  await ensureMacLibraryLinks(targetAgyHome, hostHome, fallbackHome)
}

export async function prepareIsolatedAgyHomes(params: {
  homeDir: string
  agyHomeDir: string
  hostSourceHome: string
  fallbackHome?: string
}): Promise<void> {
  await Promise.all([
    copyAgyHomeCredentials(params.hostSourceHome, params.agyHomeDir, params.fallbackHome),
    ensureMacLibraryLinks(params.homeDir, params.hostSourceHome, params.fallbackHome),
  ])
}
