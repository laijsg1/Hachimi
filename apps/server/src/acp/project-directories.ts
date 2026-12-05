import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { projectDirectorySchema } from '@hachimi/protocol'

export function expandHomeDirectory(path: string, home = homedir()) {
  if (path === '~') return home
  if (path.startsWith('~/') || (sep === '\\' && path.startsWith('~\\'))) return join(home, path.slice(2))
  return path
}

export function containsPath(root: string, path: string) {
  const child = relative(root, path)
  return child === '' || (child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child))
}

function canonicalIfPresent(path: string): string {
  const absolute = resolve(path)
  try { return realpathSync(absolute) } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return absolute
    return join(canonicalIfPresent(dirname(absolute)), basename(absolute))
  }
}

export function projectPathAliases(path: string) {
  if (process.platform !== 'darwin') return [path]
  const dataVolume = '/System/Volumes/Data'
  const primary = path.startsWith(dataVolume + '/') ? path.slice(dataVolume.length) : path
  return [primary, dataVolume + primary]
}

export function projectRoots(workspace: string, configured?: string, allowFilesystemRoot = false) {
  return [...new Set((configured === undefined ? [workspace] : configured.split(delimiter).filter(Boolean)).map((root) => {
    const expanded = expandHomeDirectory(projectDirectorySchema.parse(root))
    if (!isAbsolute(expanded)) throw new Error('project_root_must_be_absolute')
    const path = realpathSync(expanded)
    if ((!allowFilesystemRoot && dirname(path) === path) || !statSync(path).isDirectory()) throw new Error('invalid_project_root')
    return path
  }))]
}

export function projectDirectories(roots: readonly string[], protectedPaths: readonly string[]) {
  const protectedReal = [...new Set(protectedPaths.flatMap((path) => projectPathAliases(canonicalIfPresent(path))))]
  const allowed = (path: string) => roots.some((root) => containsPath(root, path))
    && !protectedReal.some((root) => containsPath(root, path))
    && !path.split(sep).some((segment) => segment === 'vault.enc')
  if (!roots.length || roots.some((root) => !allowed(root))) throw new Error('invalid_project_roots')

  function canonical(path: string) {
    const expanded = expandHomeDirectory(projectDirectorySchema.parse(path))
    if (!isAbsolute(expanded)) throw new Error('invalid_project_directory')
    const lexical = resolve(expanded)
    if (!allowed(lexical) && !allowed(realpathSync(dirname(lexical)))) throw new Error('invalid_project_directory')
    const resolved = realpathSync(lexical)
    if (!allowed(resolved)) throw new Error('invalid_project_directory')
    return resolved
  }

  function smallFile(path: string) {
    const resolved = canonical(path)
    const info = lstatSync(resolved)
    if (!info.isFile() || info.size > 4096) throw new Error('project_git_metadata_invalid')
    return readFileSync(resolved, 'utf8').trim()
  }

  function repository(path: string) {
    let current = canonical(path)
    if (!statSync(current).isDirectory()) current = dirname(current)
    while (allowed(current)) {
      const dotGit = join(current, '.git')
      const stat = lstatSync(dotGit, { throwIfNoEntry: false })
      if (stat) {
        const git = stat.isDirectory() || stat.isSymbolicLink() ? canonical(dotGit)
          : canonical(resolve(current, smallFile(dotGit).replace(/^gitdir:\s*/u, '')))
        const common = join(git, 'commondir')
        const shared = lstatSync(common, { throwIfNoEntry: false }) ? canonical(resolve(git, smallFile(common))) : git
        const worktreeIdentity = [git, shared].map((path) => {
          const { dev, ino } = statSync(path, { bigint: true })
          return [path, String(dev), String(ino)]
        })
        const head = smallFile(join(git, 'HEAD'))
        const branchLabel = head.startsWith('ref: refs/heads/') ? head.slice(16, 176)
          : /^[a-f0-9]{40,64}$/u.test(head) ? head.slice(0, 12) : null
        return { cwd: current, branchLabel, worktreeIdentity }
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }

  function directory(path: string) {
    const cwd = canonical(path)
    if (!statSync(cwd).isDirectory()) throw new Error('invalid_project_directory')
    return { cwd, branchLabel: repository(cwd)?.branchLabel ?? null }
  }

  return { roots, protectedPaths: protectedReal, directory, repository }
}
