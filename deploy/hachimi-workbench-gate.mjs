const tools = new Set([
  'read_file', 'list_dir', 'grep_search', 'find_by_name', 'write_file',
  'edit_file', 'run_command', 'search_web', 'read_url_content',
  'send_message', 'manage_subagents',
])
const subagentTypes = new Set(['self', 'research'])
const brokerTool = /^mcp_hachimi(?:(?:_[a-f0-9]{8})?_recall_context|_(?:workbench|desktop|memory|handback|c_[a-f0-9]{12})(?:_[a-f0-9]{8})?_[A-Za-z0-9_-]+)$/u
const routerTool = /^mcp_hachimi_coord(?:_[a-f0-9]{8})?_/u

function allowedSubagentCall(args) {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    && subagentTypes.has(args.TypeName)
    && (args.Workspace === undefined || args.Workspace === 'inherit')
}

function allowedTool(toolCall) {
  const { name, args } = toolCall
  if (name === 'invoke_subagent') return allowedSubagentCall(args)
  return tools.has(name) || (brokerTool.test(name) && !routerTool.test(name))
}

function uniqueKeys(json) {
  const objects = []
  for (const [token, key, colon] of json.matchAll(/("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}]/gu)) {
    if (token === '{') objects.push(new Set())
    else if (token === '}') objects.pop()
    else if (colon) {
      const properties = objects.at(-1)
      const name = JSON.parse(key)
      if (properties.has(name)) return false
      properties.add(name)
    }
  }
  return true
}

let finished = false
function finish(allowed = false) {
  if (finished) return
  finished = true
  clearTimeout(timer)
  process.stdin.destroy()
  const decision = allowed ? '{"decision":"allow"}\n' : '{"decision":"deny","reason":"Tool disabled in Hachimi Workbench"}\n'
  process.stdout.write(decision, (error) => process.exit(error ? 1 : 0))
}

const timer = setTimeout(finish, 3000)
const chunks = []
let bytes = 0
process.stdout.on('error', () => process.exit(1))
process.stdin.on('error', () => finish())
process.stdin.on('data', (chunk) => {
  bytes += chunk.length
  if (bytes > 262_144) finish()
  else chunks.push(chunk)
})
process.stdin.on('end', () => {
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))
    const payload = JSON.parse(json)
    finish(typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      && payload.hookEventName === 'PreToolUse' && typeof payload.toolCall?.name === 'string'
      && allowedTool(payload.toolCall) && uniqueKeys(json))
  } catch {
    finish()
  }
})
