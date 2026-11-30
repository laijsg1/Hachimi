import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { arxivPublicEndpoint, discussionPublicEndpoint, githubPublicOrigin, newsPublicEndpoint } from '../../../../apps/server/src/services/ambient-query.ts'
import { serveGateway } from '../../../../apps/server/src/http/gateway-server.ts'
import { createOutboundHttp } from '../../../../apps/server/src/security/outbound-http.ts'
import { createGateway, gatewayOptions } from '../../../../apps/server/src/services/gateway.ts'
import { redirectUri } from './apps-upstream.ts'
import { tlsFixture } from '../../../../apps/server/tests/support/tls.ts'

const options = gatewayOptions(process.env)
const [keys, provider, brokerUrlFile, callback = redirectUri, clock] = process.argv.slice(2)
const outbound = createOutboundHttp({ isolated: true, resolve: async () => ['127.0.0.1'],
  testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert } })
const gateway = await createGateway({
  ...options, localMode: options.localMode || new URL(callback).protocol === 'http:',
  vaultKeysPath: keys, oauthRedirectUri: callback, composioTestBase: provider,
  launch: { ...options.launch, stderrLogPath: join(options.path, '..', 'agy-stderr.log'),
    fakeAgy: options.launch.fakeAgy && { ...options.launch.fakeAgy, wireLog: join(options.path, '..', 'agy-acp-wire.jsonl') } },
  ...(clock && { ambient: { activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
    now: () => Number(readFileSync(clock, 'utf8')), pollEveryMs: 500 } }),
  outbound(input, request) {
    const url = new URL(input)
    const publicEndpoints = [arxivPublicEndpoint, discussionPublicEndpoint, newsPublicEndpoint]
    const ambient = clock && provider && (url.origin === githubPublicOrigin || publicEndpoints.includes(url.origin + url.pathname))
    return outbound(ambient ? provider + url.pathname + url.search : input, request)
  },
})
if (brokerUrlFile) writeFileSync(brokerUrlFile, gateway.broker.url, { mode: 0o600 })
await serveGateway(gateway, Number(process.env.HACHIMI_PORT ?? 0))
