import type { MemoryKey } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { readState } from '../db/runtime-state.ts'
import { initializeMemory, memoryAt } from '../db/workbench-state.ts'
import { readCustomContext } from '../proactive/context-assembler.ts'

const workspaceName = { soul: 'SOUL.md', user: 'USER.md', memory: 'memory/MEMORY.md' } as const

export async function migrateWorkspaceMemory(db: ReturnType<typeof openDatabase>, workspace: string) {
  if (readState(db, 'memory_migrated') === '1') return
  const context = await readCustomContext(workspace, 'memory')
  const content: Partial<Record<MemoryKey, string>> = {}
  for (const key of Object.keys(workspaceName) as MemoryKey[]) {
    const section = context.find(({ name }) => name === workspaceName[key])
    if (section) content[key] = section.content
  }
  initializeMemory(db, content, Date.now())
}

export async function memoryContext(db: ReturnType<typeof openDatabase>, workspace: string, revision: number) {
  const memory = memoryAt(db, revision).flatMap(({ key, content }) => {
    if (typeof content !== 'string' || !content.trim()) return []
    const name = workspaceName[key as MemoryKey]
    return name ? [{ name, text: '## ' + name + '\n\n' + content }] : []
  })
  const agents = (await readCustomContext(workspace, 'agents')).map(({ name, content }) => ({ name, text: '## ' + name + '\n\n' + content }))
  return [...agents, ...memory]
}
