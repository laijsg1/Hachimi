const routerTool = /^mcp_hachimi_coord(?:_[a-f0-9]{8})?_(list_workers|recall_context|dispatch_worker|stop_worker|steer_worker|append_worker|open_task_thread|read_task_thread|reply_task_thread)$/u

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
      && routerTool.test(payload.toolCall.name) && uniqueKeys(json))
  } catch {
    finish()
  }
})
