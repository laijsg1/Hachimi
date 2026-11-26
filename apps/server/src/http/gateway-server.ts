import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Gateway } from '../services/gateway.ts'
import { createRestHandler } from './rest.ts'
import { attachWebSocket } from './websocket.ts'

export async function serveGateway(gateway: Gateway, port: number) {
  const host = '127.0.0.1'
  const rest = createRestHandler(gateway)
  const server = createServer(rest)
  server.on('checkContinue', rest)
  const closeWebSockets = attachWebSocket(server, gateway)
  let stopping = false

  function rotateVault() {
    try {
      gateway.vault.rotate()
    } catch {
      process.stderr.write('Vault rotation failed\n')
    }
  }

  function stop() {
    if (stopping) return
    stopping = true
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    process.off('SIGUSR2', rotateVault)
    server.close()
    closeWebSockets()
    void gateway.close().catch(() => { process.exitCode = 1 })
  }

  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.on('SIGUSR2', rotateVault)
  server.listen(port, host)
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('HTTP 监听地址不可用')
    process.stdout.write(JSON.stringify({ host, port: address.port }) + '\n')
  } catch (error) {
    stop()
    throw error
  }
}
