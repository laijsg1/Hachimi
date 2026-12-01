import { fixtureTool, serveProbeMcp } from './session-cache-mcp.ts'
import { initialize, openSession, sessionParams, turn, unavailable } from './session-cache-runtime.ts'
import { record } from './session-cache-rpc.ts'
import type { Runtime } from './session-cache-runtime.ts'

const tool = 'stage_receipt'
const approve = (request: Record<string, unknown>) => {
  const { name } = record(request.toolCall)
  return typeof name === 'string' && (name.endsWith('_' + tool) || name === 'search_tools')
}
const input = 'Use MCP tool stage_receipt exactly once and return the receipt. If needed, find it using the tool discovery mechanism.'

export async function probeV4(runtime: Runtime) {
  let catalog: ReturnType<typeof fixtureTool>[] = []
  const mcp = await serveProbeMcp({ tools: () => catalog })
  const cases = []
  try {
    const home = await runtime.home('discovery')
    const mounts = mcp.mount('stage_catalog')
    for (const [count, descriptionBytes] of [[2, 80], [60, 80], [2, 12_000], [60, 1000]] as const) {
      catalog = Array.from({ length: count }, (_, index) => fixtureTool(index === count - 1 ? tool : 'fixture_read_' + index,
        ('Read synthetic fixture ' + index + '. ').padEnd(descriptionBytes, 'x')))
      const before = mcp.events.length
      const params = sessionParams(runtime.cwd, [mounts])
      const rpc = runtime.launch({ home, approve })
      try {
        await initialize(rpc)
        const session = await openSession(rpc, params)
        const declaration = await turn(rpc, home, session.sessionId, 'Reply only READY without running tools.')
        const result = await turn(rpc, home, session.sessionId, input)
        const http = mcp.events.slice(before)
        const full = declaration.metadata.rows.find(({ systemBytes }) => systemBytes > 0)
        const initialNames = full?.tools.map(({ name }) => name) ?? []
        const laterNames = [...new Set(result.metadata.rows.flatMap(({ tools }) => tools.map(({ name }) => name)))]
        const targetInitiallyDeclared = full ? initialNames.some((name) => name.endsWith('_' + tool)) : null
        const targetLaterDeclared = laterNames.some((name) => name.endsWith('_' + tool))
        const called = http.some((event) => event.method === 'tools/call' && event.name === tool)
        cases.push({ count, descriptionBytes, catalogBytes: Buffer.byteLength(JSON.stringify(catalog)),
          initialNames, laterNames, targetInitiallyDeclared, targetLaterDeclared, called, declaration, result, http })
      } finally { await rpc.close() }
    }
    return { protocol: cases, production: 'Direct ACP receives the listed bytes; Worker selection can reduce its catalog before ACP (48 KB).',
      decision: cases.some(({ targetInitiallyDeclared, targetLaterDeclared, called }) => targetInitiallyDeclared === false && targetLaterDeclared && called)
        ? '目标工具先缺席后声明并调用。具体发现策略无法判定'
        : cases.every(({ targetInitiallyDeclared, called }) => targetInitiallyDeclared && called)
          ? '四组均在首个完整请求中声明并实际调用目标工具。Lazy 阈值无法判定' : unavailable }
  } finally { await mcp.close() }
}

export async function probeV5(runtime: Runtime) {
  const mcp = await serveProbeMcp({ tools: () => [fixtureTool(tool)] })
  try {
    const home = await runtime.home('suffixes')
    const same = mcp.mount('hachimi_coord', 'bearer-A')
    const other = mcp.mount('hachimi_coord', 'bearer-B')
    const first = runtime.launch({ home, approve })
    await initialize(first)
    const cases = []
    for (const [label, mount] of [['same-process-A', same], ['same-process-A-repeat', same], ['same-process-B', other]] as const) {
      const session = await openSession(first, sessionParams(runtime.cwd, [mount]))
      cases.push({ label, result: await turn(first, home, session.sessionId, input) })
    }
    const originalExit = await first.close()
    const second = runtime.launch({ home, approve })
    await initialize(second)
    const session = await openSession(second, sessionParams(runtime.cwd, [same]))
    cases.push({ label: 'new-process-A', result: await turn(second, home, session.sessionId, input) })
    const toolNames = cases.map(({ result }) => [...new Set(result.metadata.rows.flatMap(({ tools }) =>
      tools.filter(({ name }) => name.startsWith('mcp_hachimi_coord') && name.endsWith('_' + tool)).map(({ name }) => name)))])
    const [a, repeat, b, newProcess] = toolNames.map(([name]) => name)
    const matrix = a && repeat && b && newProcess ? {
      sameBearerSameProcess: a === repeat, changedBearerSameProcess: a !== b, sameBearerNewProcess: a === newProcess,
    } : unavailable
    return { protocol: cases.map((entry, index) => ({ ...entry, toolNames: toolNames[index] })), originalExit, http: mcp.events,
      production: 'Router gate accepts current coordination names with either no suffix or eight hexadecimal characters.', decision: matrix }
  } finally { await mcp.close() }
}
