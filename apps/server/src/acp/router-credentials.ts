import { randomUUID } from 'node:crypto'
import { constants, lstatSync, realpathSync } from 'node:fs'
import { open, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const routerTokenName = 'antigravity-oauth-token'
export const vpsRouterTokenReady = '/var/lib/hachimi/router-state/credentials-ready'
export const vpsRouterCredentials = '/var/lib/hachimi/router-credentials'
export const agyCliDir = (home: string) => join(home, '.gemini', 'antigravity-cli')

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
