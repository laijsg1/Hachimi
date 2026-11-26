import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function isMissing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export function syncParent(path: string) {
  const directory = openSync(dirname(path), 'r')
  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}

export function removeFile(path: string) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

export function replaceFile(path: string, data: string, options: {
  mode: number; verify?: (temporary: string) => void; owner?: (fd: number) => void
}) {
  const temporary = path + '.new'
  removeFile(temporary)
  const fd = openSync(temporary, 'wx', options.mode)
  try {
    options.owner?.(fd)
    writeFileSync(fd, data)
    options.verify?.(temporary)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
  syncParent(path)
}
