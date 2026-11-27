import { expect, it } from 'vitest'
import { isWorkbenchManagementRequest } from '../src/services/workbench-tools.ts'

it.each([
  '每天早上八点叫我看天气',
  '把早间巡检取消',
  '每周整理上周的数据',
  '接入 MCP 服务器',
  'Connect a custom MCP server',
  'List all configured MCP servers',
  '查看 MCP 服务器地址',
  'https://example.test/mcp',
  '{"mcpServers":{"service":{"url":"https://example.test/mcp"}}}',
  '{"url":"https://example.test/service","type":"http"}',
  'Schedule a weekly check',
])('offers management tools for %s', (text) => {
  expect(isWorkbenchManagementRequest(text)).toBe(true)
})

it.each([
  '', '你好', '总结这篇文章', '{"query":"公开资料"}', 'Explain this article https://example.test/report',
  'Use the hachimi MCP tool fetch_example to fetch https://example.com/',
  'Use the GitHub MCP tool to add this issue',
])(
  'keeps ordinary task execution for %s',
  (text) => { expect(isWorkbenchManagementRequest(text)).toBe(false) },
)
