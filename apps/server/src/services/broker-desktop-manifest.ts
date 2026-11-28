import { z } from 'zod'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'

export const browserTool = /^browser_[a-z0-9_]+$/u
const definition = z.looseObject({
  name: z.string().min(1).max(128), description: z.string().optional(), inputSchema: z.record(z.string(), z.unknown()),
})
const page = z.object({ tools: z.array(definition), nextCursor: z.string().optional() })
export type DesktopToolManifest = readonly z.output<typeof definition>[]

export async function discoverDesktopTools(bridge: DesktopMcpBridge, parent: AbortSignal): Promise<DesktopToolManifest> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)])
  const session = await bridge.openSession(signal)
  const tools = new Map<string, z.output<typeof definition>>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  try {
    do {
      const listed = page.parse(await session.listTools(signal, cursor ? { cursor } : {}))
      for (const tool of listed.tools) {
        if (!browserTool.test(tool.name)) continue
        if (tools.has(tool.name)) throw new Error('desktop_mcp_duplicate_tools')
        tools.set(tool.name, tool)
      }
      cursor = listed.nextCursor
      if (cursor) {
        if (cursors.has(cursor) || cursors.size >= 32) throw new Error('desktop_mcp_invalid_cursor')
        cursors.add(cursor)
      }
    } while (cursor)
    return [...tools.values()]
  } finally {
    await session.close()
  }
}
