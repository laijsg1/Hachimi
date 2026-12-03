import { readFileSync, writeFileSync } from 'node:fs'
import { serveGateway } from '../../../../apps/server/src/http/gateway-server.ts'
import { createOutboundHttp } from '../../../../apps/server/src/security/outbound-http.ts'
import { createGateway, gatewayOptions } from '../../../../apps/server/src/services/gateway.ts'
import { getBrokerAccount } from '../../../../apps/server/src/db/broker.ts'
import { openDatabase } from '../../../../apps/server/src/db/database.ts'
import { tlsFixture } from '../../../../apps/server/tests/support/tls.ts'

const fixture: {
  keys: string; token: string; capture: string; endpoint: string
  opsToken: string; provision: boolean; overBudget?: boolean
} = JSON.parse(readFileSync(process.argv[2]!, 'utf8'))
const options = gatewayOptions(process.env)
const gateway = await createGateway({
  ...options,
  vaultKeysPath: fixture.keys, vaultOpsToken: fixture.opsToken,
  workerBrokerAccess: () => [{ accountId: 'fixture-account', grantedTools: fixture.overBudget ? ['read', 'write', 'large'] : ['read', 'write'] }],
  outbound: createOutboundHttp({
    resolve: async () => ['127.0.0.1'],
    testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert },
  }),
})
try {
  if (fixture.provision) {
    gateway.broker.connectAccount({
      id: 'fixture-account', connectionId: 'test-connection', label: 'Isolated account', endpoint: fixture.endpoint,
    }, [
      { name: 'read', description: 'Read one record', action: 'Read record', access: 'read', inputSchema: { type: 'object' } },
      { name: 'write', description: 'Write a fixture record', action: 'Update record', access: 'vault',
        inputSchema: { type: 'object', properties: { value: {} } } },
      { name: 'large', description: 'λ'.repeat(25_000), action: 'Read record', access: 'read', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } },
    ], Buffer.from(fixture.token))
  }
  if (!fixture.provision) {
    using db = openDatabase(options.path)
    const status = getBrokerAccount(db, 'fixture-account')?.status
    writeFileSync(fixture.capture + '.account', JSON.stringify({ status }), { mode: 0o600 })
  }
  const mount = gateway.broker.mount
  gateway.broker.mount = (...args) => {
    const mounted = mount(...args)
    writeFileSync(fixture.capture, JSON.stringify({ task: args[0].id, server: mounted.servers[0] }), { mode: 0o600 })
    return mounted
  }
  writeFileSync(fixture.capture + '.url', gateway.broker.url, { mode: 0o600 })
  await serveGateway(gateway, Number(process.env.HACHIMI_PORT ?? 0))
} catch (error) {
  await gateway.close()
  throw error
}
