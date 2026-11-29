import { randomUUID } from 'node:crypto'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readlink, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const routerTokenName = 'antigravity-oauth-token'
export const vpsRouterTokenReady = '/var/lib/hachimi/router-state/credentials-ready'
export const vpsRouterCredentials = '/var/lib/hachimi/router-credentials'
export const agyCliDir = (home: string) => join(home, '.gemini', 'antigravity-cli')
const macLibraryDirs = ['Keychains', 'Preferences'] as const

export async function ensureSymlink(target: string, linkPath: string, sandboxHome?: string) {
  const info = await lstat(linkPath).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
  if (info?.isSymbolicLink()) {
    if ((await readlink(linkPath)) === target) return
  } else if (info) {
    if (!sandboxHome) throw new Error('Invalid sandbox symlink path')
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

export async function ensureMacLibraryLinks(home: string, sourceHome: string) {
  if (process.platform !== 'darwin') return
  const existing = (await Promise.all(macLibraryDirs.map(async (entry) => {
    const target = resolve(sourceHome, 'Library', entry)
    const info = await stat(target).catch(() => undefined)
    return info?.isDirectory() ? { entry, target } : undefined
  }))).filter((item): item is { entry: typeof macLibraryDirs[number]; target: string } => Boolean(item))
  if (!existing.length) return
  const library = join(home, 'Library')
  await mkdir(library, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  })
  if (!(await lstat(library)).isDirectory()) throw new Error('Invalid Library directory')
  await Promise.all(existing.map(({ entry, target }) => ensureSymlink(target, join(library, entry), home)))
}

export function privateToken(path: string, accessMask = 0o077) {
  const info = lstatSync(path)
  if (realpathSync(path) !== path || !info.isFile() || info.nlink !== 1 || (info.mode & accessMask)
    || !info.size || info.size > 64 * 1024) throw new Error('router_credential_invalid')
  return info
}

export async function copyRouterToken(source: string, destination: string, mode: number, accessMask?: number) {
  const expected = privateToken(source, accessMask)
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const temporary = destination + '.' + randomUUID()
  const buffer = Buffer.alloc(64 * 1024 + 1)
  try {
    const info = await input.stat()
    if (info.dev !== expected.dev || info.ino !== expected.ino || info.uid !== expected.uid || info.mode !== expected.mode) {
      throw new Error('router_credential_changed')
    }
    const { bytesRead } = await input.read(buffer)
    if (bytesRead !== info.size) throw new Error('router_credential_changed')
    await writeFile(temporary, buffer.subarray(0, bytesRead), { flag: 'wx', mode })
    await rename(temporary, destination)
  } finally {
    buffer.fill(0)
    await input.close()
    await rm(temporary, { force: true })
  }
}

export async function syncVpsRouterToken(home: string, signedIn: boolean) {
  const target = join(vpsRouterCredentials, routerTokenName)
  try {
    if (signedIn) {
      await copyRouterToken(join(agyCliDir(realpathSync(home)), routerTokenName), target, 0o440)
      await writeFile(vpsRouterTokenReady, '', { mode: 0o644 })
      return
    }
  } catch {}
  await Promise.all([rm(vpsRouterTokenReady, { force: true }), rm(target, { force: true })])
}
