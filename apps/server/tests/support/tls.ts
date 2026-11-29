import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:https'

export const tlsFixture = {
  key: readFileSync(new URL('../fixtures/outbound-tls-key.pem', import.meta.url)),
  cert: readFileSync(new URL('../fixtures/outbound-tls-cert.pem', import.meta.url)),
}

export async function serveTls(handle: (request: IncomingMessage, response: ServerResponse) => void, credentials = tlsFixture) {
  const server = createServer(credentials, handle)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  return {
    url: 'https://mcp.test:' + port, port,
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
