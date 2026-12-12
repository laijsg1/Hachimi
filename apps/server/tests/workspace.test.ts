import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { assembleContext } from '../src/proactive/context-assembler.ts'
import { readReport, reportAttachments } from '../src/workspace/reports.ts'
import { isSafeFileName } from '../src/workspace/safe-files.ts'

async function withWorkspace(run: (workspace: string, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-workspace-'))
  const workspace = join(root, 'workspace')
  try {
    await mkdir(workspace)
    await run(workspace, root)
  } finally {
    await rm(root, { force: true, recursive: true })
  }
}

describe('workspace memory and reports', () => {
  it('skips unmodified defaults including legacy SOUL, then loads edited sections in stable order', () => withWorkspace(async (workspace) => {
    const template = (name: string) => readFile(new URL('../src/proactive/templates/' + name, import.meta.url), 'utf8')
    await mkdir(join(workspace, 'memory'))
    for (const name of ['AGENTS.md', 'SOUL.md', 'USER.md', 'MEMORY.md']) {
      const path = name === 'MEMORY.md' ? join(workspace, 'memory', name) : join(workspace, name)
      const value = await template(name === 'SOUL.md' ? 'SOUL.legacy.md' : name)
      await writeFile(path, '\n' + value.replaceAll('\n', '\r\n'))
    }
    expect(await assembleContext(workspace)).toEqual([])
    await writeFile(join(workspace, 'AGENTS.md'), '指导')
    await writeFile(join(workspace, 'SOUL.md'), '价值观')
    await writeFile(join(workspace, 'USER.md'), '用户偏好')
    await writeFile(join(workspace, 'memory', 'MEMORY.md'), '长期记忆')
    expect(await assembleContext(workspace)).toEqual([
      { name: 'AGENTS.md', text: '## AGENTS.md\n\n指导' },
      { name: 'SOUL.md', text: '## SOUL.md\n\n价值观' },
      { name: 'USER.md', text: '## USER.md\n\n用户偏好' },
      { name: 'memory/MEMORY.md', text: '## memory/MEMORY.md\n\n长期记忆' },
    ])
  }))

  it('rejects traversal, symlinked parents and files, hard links and unsupported extensions', () => withWorkspace(async (workspace, root) => {
    const outside = join(root, 'outside.md')
    await writeFile(outside, 'private')
    await symlink(root, join(workspace, 'reports'))
    await symlink(root, join(workspace, 'memory'))
    await symlink(outside, join(workspace, 'SOUL.md'))
    expect(await assembleContext(workspace)).toEqual([])
    expect(await readReport(workspace, 'outside.md')).toBeUndefined()
    await rm(join(workspace, 'reports'))
    await mkdir(join(workspace, 'reports'))
    await symlink(outside, join(workspace, 'reports', 'sym.md'))
    await link(outside, join(workspace, 'reports', 'hard.md'))
    await writeFile(join(workspace, 'reports', 'fake.exe'), 'denied')
    await writeFile(join(workspace, 'reports', 'widget.html'), '<h1>ok</h1>')
    await writeFile(join(workspace, 'reports', 'icon.svg'), '<svg/>')
    const allowed = '研究 1.md'
    await writeFile(join(workspace, 'reports', allowed), '# 报告')
    for (const name of ['../outside.md', 'sym.md', 'hard.md', 'fake.exe', '%2e%2e%2foutside.md', '']) {
      expect(await readReport(workspace, name)).toBeUndefined()
    }
    expect(await readReport(workspace, 'widget.html')).toEqual({ mediaType: 'text/html; charset=utf-8', bytes: Buffer.from('<h1>ok</h1>') })
    expect(await readReport(workspace, 'icon.svg')).toEqual({ mediaType: 'image/svg+xml', bytes: Buffer.from('<svg/>') })
    expect(await readReport(workspace, allowed)).toEqual({ mediaType: 'text/markdown; charset=utf-8', bytes: Buffer.from('# 报告') })
    expect(await reportAttachments(workspace, '[研究](reports/' + encodeURIComponent(allowed) + ') [拒绝](reports/sym.md)'))
      .toMatchObject([{ name: allowed, url: '/api/workspace/files/' + encodeURIComponent(allowed) }])
  }))

  it('never accepts path delimiters, encodings or NUL in generated filenames', () => {
    fc.assert(fc.property(fc.string(), fc.constantFrom('/', '\\', '%', '\0'), fc.string(), (prefix, delimiter, suffix) => {
      expect(isSafeFileName(prefix + delimiter + suffix + '.md')).toBe(false)
    }))
  })
})
