import { parseArgs } from 'node:util'
import { modelUsagePath, modelUsageSummarySchema, parseModelUsageParams } from '@hachimi/protocol'

const options = {
  url: { type: 'string' },
  'from-ms': { type: 'string' },
  'to-ms': { type: 'string' },
  role: { type: 'string' },
  origin: { type: 'string' },
  model: { type: 'string' },
  'group-by': { type: 'string' },
  summary: { type: 'boolean' },
} as const
const help = 'HACHIMI_AUTH_TOKEN=<token> pnpm --filter @hachimi/ctl usage-stats --url <gateway> --from-ms <ms> --to-ms <ms> [--role <role>] [--origin <origin>] [--model <id>] [--group-by <role|model|role,model>] [--summary]'

function percent(value: number | null | undefined) {
  return typeof value === 'number' ? (value * 100).toFixed(2) + '%' : 'N/A'
}

try {
  const { values, tokens } = parseArgs({ options, tokens: true })
  if (!values.url || tokens.length !== new Set(tokens.map((token) => token.kind === 'option' && token.name)).size) throw new Error(help)
  const base = new URL(values.url)
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new Error('网关 URL 必须是 HTTP(S) origin')
  }
  const url = new URL(modelUsagePath, base)
  const { 'from-ms': fromMs, 'to-ms': toMs, 'group-by': groupBy, role, origin, model } = values
  for (const [key, value] of Object.entries({ fromMs, toMs, groupBy, role, origin, model })) {
    if (value !== undefined) url.searchParams.set(key, value)
  }
  if (!parseModelUsageParams(url.searchParams)) throw new Error(help)
  const token = process.env.HACHIMI_AUTH_TOKEN
  if (!token || /\s/u.test(token)) throw new Error('需要有效的 HACHIMI_AUTH_TOKEN')
  const response = await fetch(url, {
    headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error('模型用量查询失败 (HTTP ' + response.status + ')')
  const result = modelUsageSummarySchema.safeParse(await response.json())
  if (!result.success) throw new Error('模型用量网关响应无效')
  if (values.summary) {
    const { scope, groups } = result.data
    console.log(`attempts=${scope.attempts} overallPairCoverage=${percent(scope.overallPairCoverage)}`)
    for (const group of groups) {
      const label = [group.role ?? '*', group.model ?? '*'].join(' / ')
      console.log(`${label}: cacheHitRate=${percent(group.cacheHitRate)} cacheHitRateLowerBound=${group.cacheHitRateLowerBound == null ? '无法给出' : percent(group.cacheHitRateLowerBound)} pairCoverage=${percent(group.pairCoverage)} (${group.measuredCalls}/${group.observedCalls})`)
    }
  } else {
    console.log(JSON.stringify(result.data, null, 2))
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : '模型用量查询失败')
  process.exitCode = 1
}
