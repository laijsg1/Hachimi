import { once } from 'node:events'
import { createServer } from 'node:http'
import { serverHealth } from '../services/health.ts'

const host = '127.0.0.1'
const port = Number(process.env.HACHIMI_PORT ?? 8787)
const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify(serverHealth()))
    return
  }

  response.writeHead(404)
  response.end()
})

server.listen(port, host)
await once(server, 'listening')
const address = server.address()
if (!address || typeof address === 'string') throw new Error('HTTP 监听地址不可用')
process.stdout.write(JSON.stringify({ host, port: address.port }) + '\n')
