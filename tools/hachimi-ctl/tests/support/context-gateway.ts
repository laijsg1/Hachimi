import { readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { serveGateway } from '../../../../apps/server/src/http/gateway-server.ts'
import { createOutboundHttp } from '../../../../apps/server/src/security/outbound-http.ts'
import { createVaultStore } from '../../../../apps/server/src/security/vault-store.ts'
import { createGateway, gatewayOptions } from '../../../../apps/server/src/services/gateway.ts'
import { tlsFixture } from '../../../../apps/server/tests/support/tls.ts'

const fixture: { keys: string; canary: string; capture: string; endpoint?: string } = JSON.parse(readFileSync(process.argv[2]!, 'utf8'))
const options = gatewayOptions(process.env)
const vault = createVaultStore(dirname(options.path), fixture.keys)
vault.write({ recordId: 'recall-canary', kind: 'broker_credential', bindingHash: 'b'.repeat(64) }, Buffer.from(fixture.canary))
const gateway = await createGateway({
  ...options,
  vaultKeysPath: fixture.keys,
  workerBrokerAccess: fixture.endpoint ? () => [{ accountId: 'recall-fixture', grantedTools: ['read'] }] : undefined,
  outbound: createOutboundHttp({
    resolve: async () => ['127.0.0.1'],
    testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert },
  }),
})
try {
  if (fixture.endpoint) gateway.broker.connectAccount({
    id: 'recall-fixture', connectionId: 'fixture-connection', label: 'Fixture connector', endpoint: fixture.endpoint,
  }, [{ name: 'read', description: 'Fixture read', action: 'Read record', access: 'read', inputSchema: { type: 'object' } }],
  Buffer.from(fixture.canary))
  const mountRecall = gateway.broker.mountRecall
  gateway.broker.mountRecall = (...args) => {
    const mount = mountRecall(...args)
    if (mount) writeFileSync(fixture.capture, JSON.stringify({ id: args[0].id, server: mount.server }), { mode: 0o600 })
    return mount
  }
  await serveGateway(gateway, Number(process.env.HACHIMI_PORT ?? 0))
} catch (error) {
  await gateway.close()
  throw error
}
