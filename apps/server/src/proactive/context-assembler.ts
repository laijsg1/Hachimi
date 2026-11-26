import { readFile } from 'node:fs/promises'
import { readWorkspaceFile } from '../workspace/safe-files.ts'

const sources = [
  { label: 'AGENTS.md', name: 'AGENTS.md', directory: null, templates: ['AGENTS.md'] },
  { label: 'SOUL.md', name: 'SOUL.md', directory: null, templates: ['SOUL.md', 'SOUL.legacy.md'] },
  { label: 'USER.md', name: 'USER.md', directory: null, templates: ['USER.md'] },
  { label: 'memory/MEMORY.md', name: 'MEMORY.md', directory: 'memory', templates: ['MEMORY.md'] },
] as const

const normalized = (content: string) => content.replace(/\r\n/gu, '\n').trim()
const template = (name: string) => readFile(new URL('./templates/' + name, import.meta.url), 'utf8')

export async function readCustomContext(workspace: string, scope: 'all' | 'memory' | 'agents' = 'all') {
  const selected = sources.filter(({ label }) => scope === 'all' || (scope === 'agents') === (label === 'AGENTS.md'))
  const sections = await Promise.all(selected.map(async ({ label, name, directory, templates }) => {
    const bytes = await readWorkspaceFile(workspace, directory, name, 32_768)
    const content = bytes && normalized(bytes.toString('utf8'))
    if (!content) return
    const defaults = await Promise.all(templates.map(template))
    if (defaults.some((value) => normalized(value) === content)) return
    return { name: label, content: bytes.toString('utf8') }
  }))
  return sections.filter((section) => section !== undefined)
}

export async function assembleContext(workspace: string) {
  return (await readCustomContext(workspace)).map(({ name, content }) => ({
    name, text: '## ' + name + '\n\n' + normalized(content),
  }))
}
