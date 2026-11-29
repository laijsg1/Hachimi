import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { expandHomeDirectory, projectDirectories, projectRoots } from '../src/acp/project-directories.ts'

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean()
})

describe('projectDirectories home expansion', () => {
  it('expands leading ~ and ~/ paths to the home directory', () => {
    expect(expandHomeDirectory('~', '/Users/example')).toBe('/Users/example')
    expect(expandHomeDirectory('~/repo/app', '/Users/example')).toBe(join('/Users/example', 'repo/app'))
    expect(expandHomeDirectory('~other/repo', '/Users/example')).toBe('~other/repo')
    expect(expandHomeDirectory('/abs/repo', '/Users/example')).toBe('/abs/repo')
  })

  it('resolves ~/ project roots and directories inside allowed roots', () => {
    const home = homedir()
    const tempParent = mkdtempSync(join(home, '.hachimi-projdir-test-'))
    cleanups.push(() => rmSync(tempParent, { recursive: true, force: true }))
    const repo = join(tempParent, 'repo')
    mkdirSync(repo)
    const relativeToHome = '~/' + tempParent.slice(home.length + 1) + '/repo'

    const roots = projectRoots(home, relativeToHome)
    expect(roots).toEqual([realpathSync(repo)])

    const resolver = projectDirectories([realpathSync(tempParent)], [])
    expect(resolver.directory(relativeToHome)).toEqual({
      cwd: realpathSync(repo),
      branchLabel: null,
    })
  })

  it('rejects ~/ paths outside configured roots', () => {
    const root = mkdtempSync(join(tmpdir(), 'hachimi-root-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const resolver = projectDirectories([realpathSync(root)], [])
    expect(() => resolver.directory('~/outside-root')).toThrow('invalid_project_directory')
    expect(() => resolver.directory('~other/outside-root')).toThrow('invalid_project_directory')
  })
})
