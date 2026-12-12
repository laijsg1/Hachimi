import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Gateway } from '../services/gateway.ts'
import { createRestHandler } from './rest.ts'
import { opsPairingHandler } from './pairing.ts'
import { attachWebSocket } from './websocket.ts'

export type ServeGatewayOptions = {
  signals?: boolean
  announce?: boolean
}

export type ServedGateway = (() => void) & {
  port: number
  close: () => Promise<void>
  stop: () => void
  server: ReturnType<typeof createServer>
  url: string
}

export async function serveGateway(
  gateway: Gateway,
  port: number,
  options?: ServeGatewayOptions,
): Promise<ServedGateway> {
  const signals = options?.signals ?? true
  const announce = options?.announce ?? true
  const host = gateway.bindHost
  const rest = createRestHandler(gateway)
  const server = createServer(rest)
  server.on('checkContinue', rest)
  const opsHandler = gateway.opsPort === undefined ? undefined : opsPairingHandler(gateway, gateway.opsPort)
  const ops = opsHandler && createServer({ maxHeaderSize: 8192, headersTimeout: 5000 }, opsHandler)
  if (opsHandler) ops?.on('checkContinue', opsHandler)
  const closeWebSockets = attachWebSocket(server, gateway)
  let stopping = false
  let closingPromise: Promise<void> | undefined

  function rotateVault() {
    try {
      gateway.vault.rotate()
    } catch {
      process.stderr.write('Vault rotation failed\n')
    }
  }

  function closeServer(httpServer: ReturnType<typeof createServer>) {
    if (!httpServer.listening) return Promise.resolve()
    return new Promise<void>((resolve) => {
      httpServer.close(() => resolve())
      httpServer.closeAllConnections()
    })
  }

  function close(): Promise<void> {
    if (closingPromise) return closingPromise
    stopping = true
    if (signals) {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      process.off('SIGUSR2', rotateVault)
    }
    closeWebSockets()
    closingPromise = Promise.all([
      closeServer(server),
      ops ? closeServer(ops) : Promise.resolve(),
      gateway.close(),
    ]).then(() => undefined)
    return closingPromise
  }

  function stop() {
    if (stopping) return
    void close().catch(() => { process.exitCode = 1 })
  }

  if (signals) {
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    process.on('SIGUSR2', rotateVault)
  }
  try {
    server.listen(port, host)
    if (ops && gateway.opsPort !== undefined) ops.listen(gateway.opsPort, '127.0.0.1')
    await Promise.all([once(server, 'listening'), ops && once(ops, 'listening')])
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('HTTP 监听地址不可用')
    gateway.bindPort(address.port)
    if (announce) process.stdout.write(JSON.stringify({ host, port: address.port }) + '\n')
    return Object.assign(stop, {
      port: address.port,
      close,
      stop,
      server,
      url: `http://${host}:${address.port}`,
    })
  } catch (error) {
    await close().catch(() => undefined)
    throw error
  }
}
