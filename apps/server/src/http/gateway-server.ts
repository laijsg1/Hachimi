import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Gateway } from '../services/gateway.ts'
import { createRestHandler } from './rest.ts'
import { opsPairingHandler } from './pairing.ts'
import { attachWebSocket } from './websocket.ts'

export async function serveGateway(gateway: Gateway, port: number) {
  const host = gateway.bindHost
  const rest = createRestHandler(gateway)
  const server = createServer(rest)
  server.on('checkContinue', rest)
  const opsHandler = gateway.opsPort === undefined ? undefined : opsPairingHandler(gateway, gateway.opsPort)
  const ops = opsHandler && createServer({ maxHeaderSize: 8192, headersTimeout: 5000 }, opsHandler)
  if (opsHandler) ops?.on('checkContinue', opsHandler)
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
    ops?.close()
    ops?.closeAllConnections()
    closeWebSockets()
    void gateway.close().catch(() => { process.exitCode = 1 })
  }

  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  process.on('SIGUSR2', rotateVault)
  try {
    server.listen(port, host)
    if (ops && gateway.opsPort !== undefined) ops.listen(gateway.opsPort, '127.0.0.1')
    await Promise.all([once(server, 'listening'), ops && once(ops, 'listening')])
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('HTTP 监听地址不可用')
    gateway.bindPort(address.port)
    process.stdout.write(JSON.stringify({ host, port: address.port }) + '\n')
    return stop
  } catch (error) {
    stop()
    throw error
  }
}
