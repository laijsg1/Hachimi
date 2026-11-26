import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { join } from 'node:path'

export function isSafeFileName(name: string) {
  return name.length <= 180 && /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_. -]*$/u.test(name)
    && !name.endsWith('.') && !name.endsWith(' ')
}

const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const directoryFlags = fileFlags | constants.O_DIRECTORY
const sameFile = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino
const descriptorPath = (fd: number, fallback: string) => process.platform === 'linux' ? '/proc/self/fd/' + fd : fallback

export async function readWorkspaceFile(workspace: string, directory: 'memory' | 'reports' | null, name: string, limit: number, turnId?: string) {
  if (!isSafeFileName(name) || (turnId && !isSafeFileName(turnId))) return
  try {
    const rootPath = await realpath(workspace)
    await using root = await open(rootPath, directoryFlags)
    const directoryPath = directory ? join(rootPath, directory) : rootPath
    await using nested = directory ? await open(join(descriptorPath(root.fd, rootPath), directory), directoryFlags) : undefined
    const base = nested ?? root
    const parentPath = turnId ? join(directoryPath, turnId) : directoryPath
    await using turn = turnId ? await open(join(descriptorPath(base.fd, directoryPath), turnId), directoryFlags) : undefined
    const parent = turn ?? base
    const parentIdentity = await parent.stat()
    const filePath = join(descriptorPath(parent.fd, parentPath), name)
    const canonicalPath = join(parentPath, name)
    if (await realpath(canonicalPath) !== canonicalPath) return
    await using file = await open(filePath, fileFlags)
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit
      || !sameFile(stat, await lstat(canonicalPath)) || !sameFile(parentIdentity, await lstat(parentPath))) return
    const buffer = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    if (size !== stat.size || await realpath(canonicalPath) !== canonicalPath
      || !sameFile(parentIdentity, await lstat(parentPath)) || !sameFile(stat, await lstat(canonicalPath))) return
    return buffer.subarray(0, size)
  } catch (error) {
    if (error instanceof Error && 'code' in error
      && ['ENOENT', 'ELOOP', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code))) return
    throw error
  }
}
