import { desktopTakeoverReasonSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { allowedBrowserTools } from '../desktop-daemon/tools-adapter.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import { loginFillInput, totpFillInput, vaultLoginsInput } from './vault-browser-fill.ts'

export const takeoverRequestInput = z.strictObject({
  reason: desktopTakeoverReasonSchema,
  summary: z.string().max(200).optional(),
})
const { $schema: _, ...takeoverInputSchema } = z.toJSONSchema(takeoverRequestInput, { io: 'input' })

export const browserTool = /^browser_[a-z0-9_]+$/u
export const allowedDesktopBrowserTools = new Set<string>([
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_select_option',
  'browser_hover',
  'browser_drag',
  'browser_wait_for',
  'browser_take_screenshot',
  'browser_evaluate',
  'browser_tabs',
  'browser_close',
  'browser_handle_dialog',
  'browser_file_upload',
  'browser_console_messages',
  'browser_network_requests',
  'browser_resize',
])
const definition = z.looseObject({
  name: z.string().min(1).max(128), description: z.string().optional(), inputSchema: z.record(z.string(), z.unknown()),
})
const page = z.object({ tools: z.array(definition), nextCursor: z.string().optional() })
export type DesktopToolManifest = readonly z.output<typeof definition>[]
const vaultTools = [
  { name: 'list_vault_logins', description: '列出保险库登录项的 ID、站点、用户名与 TOTP 状态。', inputSchema: z.toJSONSchema(vaultLoginsInput) },
  { name: 'browser_fill_vault_login', description: '在当前 HTTPS 网页填充指定保险库登录项的账号与密码。可指定 CSS 选择器，也可指定登录按钮。', inputSchema: z.toJSONSchema(loginFillInput) },
  { name: 'browser_fill_vault_totp', description: '在当前 HTTPS 网页填充指定保险库登录项的动态验证码。可指定验证码输入框的 CSS 选择器。', inputSchema: z.toJSONSchema(totpFillInput) },
] satisfies DesktopToolManifest
const takeoverTools = [
  {
    name: 'browser_request_human_takeover',
    description: '当当前网页遇到无法自动处理的登录、人机验证、硬件密钥、短信或邮箱验证码等需要用户在浏览器中亲自操作的步骤时调用，登记等待人工接管。仅在返回 accepted: true 后再简短告知用户需要完成的操作并结束本轮；若返回 pageChanged: true，说明页面已自动更新，请直接阅读附带的最新快照继续完成并交付任务。',
    inputSchema: takeoverInputSchema,
  },
] satisfies DesktopToolManifest

/** Returns the full static manifest of 20 built-in browser tools + 3 vault tools + takeover tool for lazy local startup. */
export function builtinDesktopTools(): DesktopToolManifest {
  return [
    ...allowedBrowserTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: structuredClone(tool.inputSchema),
    })),
    ...vaultTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: structuredClone(tool.inputSchema),
    })),
    ...takeoverTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: structuredClone(tool.inputSchema),
    })),
  ]
}

export async function discoverDesktopTools(
  bridge: DesktopMcpBridge & { staticTools?: DesktopToolManifest },
  parent: AbortSignal,
): Promise<DesktopToolManifest> {
  if (bridge.staticTools) return bridge.staticTools
  const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)])
  const session = await bridge.openSession(signal)
  const tools = new Map<string, z.output<typeof definition>>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  try {
    do {
      const listed = page.parse(await session.listTools(signal, cursor ? { cursor } : {}))
      for (const tool of listed.tools) {
        if (!allowedDesktopBrowserTools.has(tool.name) || vaultTools.some(({ name }) => name === tool.name)
          || takeoverTools.some(({ name }) => name === tool.name)) continue
        if (tools.has(tool.name)) throw new Error('desktop_mcp_duplicate_tools')
        tools.set(tool.name, tool)
      }
      cursor = listed.nextCursor
      if (cursor) {
        if (cursors.has(cursor) || cursors.size >= 32) throw new Error('desktop_mcp_invalid_cursor')
        cursors.add(cursor)
      }
    } while (cursor)
    if (!tools.size) return []
    return [...tools.values(), ...(tools.has('browser_evaluate') ? vaultTools : vaultTools.slice(0, 1)), ...takeoverTools]
  } finally {
    await session.close()
  }
}
