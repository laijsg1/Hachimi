import { serveTls } from '../../../../apps/server/tests/support/tls.ts'

export function vaultUpstream(secret: string) {
  const calls: { method?: string; path?: string; key?: string | string[] }[] = []
  return serveTls((request, response) => {
    calls.push({ method: request.method, path: request.url, key: request.headers['x-api-key'] })
    if (request.headers['x-api-key'] !== secret) {
      response.writeHead(401).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data: { id: 'invoice-closed-loop', total: 175 }, private: secret }))
  }).then((server) => ({ ...server, calls }))
}
