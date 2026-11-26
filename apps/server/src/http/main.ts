import { once } from 'node:events'
import { createServer } from 'node:http'
import { createGateway, gatewayOptions } from '../services/gateway.ts'
import { createRestHandler } from './rest.ts'
import { attachWebSocket } from './websocket.ts'

const host = '127.0.0.1'
const port = Number(process.env.HACHIMI_PORT ?? 8787)
const gateway = await createGateway(gatewayOptions(process.env))
const rest = createRestHandler(gateway)
const server = createServer(rest)
server.on('checkContinue', rest)
const closeWebSockets = attachWebSocket(server, gateway)
let stopping = false

function stop() {
  if (stopping) return
  stopping = true
  server.close()
  closeWebSockets()
  void gateway.close().catch(() => { process.exitCode = 1 })
}

process.once('SIGINT', stop)
process.once('SIGTERM', stop)
server.listen(port, host)
await once(server, 'listening')
const address = server.address()
if (!address || typeof address === 'string') throw new Error('HTTP 监听地址不可用')
process.stdout.write(JSON.stringify({ host, port: address.port }) + '\n')
