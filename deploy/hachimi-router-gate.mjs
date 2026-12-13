const routerTool = /^mcp_hachimi_coord(?:_[a-f0-9]{8})?_(list_workers|recall_context|dispatch_worker|stop_worker|steer_worker|append_worker|open_task_thread|read_task_thread|reply_task_thread|settle_task_thread_checkin|memory|show_card)$/u
const allowedShortTools = new Set([
  'list_workers', 'recall_context', 'dispatch_worker', 'stop_worker',
  'steer_worker', 'append_worker', 'open_task_thread', 'read_task_thread', 'reply_task_thread', 'settle_task_thread_checkin', 'memory', 'show_card',
])
const coordServerName = /^hachimi_coord(?:_[a-f0-9]{8})?$/u
const routerSchemaPath = /\/\.gemini\/antigravity-cli\/mcp\/hachimi_coord(?:_[a-f0-9]{8})?\/(?:recall_context|list_workers|dispatch_worker|stop_worker|steer_worker|append_worker|open_task_thread|read_task_thread|reply_task_thread|settle_task_thread_checkin|memory|show_card)\.json$/u

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function allowedTool(toolCall) {
  const { name, args } = toolCall
  if (routerTool.test(name)) return true
  if (name === 'call_mcp_tool' || name === 'get_mcp_tool_schema') {
    return isRecord(args)
      && typeof args.ServerName === 'string' && coordServerName.test(args.ServerName)
      && typeof args.ToolName === 'string' && allowedShortTools.has(args.ToolName)
  }
  if (name === 'read_file') {
    return isRecord(args)
      && typeof args.Path === 'string' && !args.Path.includes('..') && !args.Path.includes('\0')
      && routerSchemaPath.test(args.Path)
  }
  return false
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
  const decision = allowed ? '{"decision":"allow"}\n' : '{"decision":"deny","reason":"Tool disabled in Hachimi Router"}\n'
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
