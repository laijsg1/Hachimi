import { existsSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runIsolatedCommand } from '../hachimi-ctl/src/isolated-process.ts'

export async function nestedWorktreeGlobs() {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  if (!existsSync(new URL('../../.git', import.meta.url))) return []
  const result = await runIsolatedCommand('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: root })
  if (result.exitCode !== 0) throw new Error(result.errors)
  return result.output.split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => relative(root, field.slice('worktree '.length)))
    .filter((path) => path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path))
    .map((path) => path.split(sep).join('/').replace(/([*?{}()[\]!+@])/gu, '\\$1') + '/**')
}
