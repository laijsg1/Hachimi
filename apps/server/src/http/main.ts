import { createGateway, gatewayOptions } from '../services/gateway.ts'
import { serveGateway } from './gateway-server.ts'

let stdinClosed = false
let stopServer: (() => void) | undefined

if (process.env.HACHIMI_EXIT_ON_STDIN_EOF === '1') {
  const onStdinEof = () => {
    if (stdinClosed) return
    stdinClosed = true
    process.stdin.off('end', onStdinEof)
    process.stdin.off('close', onStdinEof)
    process.stdin.pause()
    stopServer?.()
  }
  process.stdin.resume()
  process.stdin.unref()
  process.stdin.once('end', onStdinEof)
  process.stdin.once('close', onStdinEof)
}

const gateway = await createGateway(gatewayOptions(process.env))
if (stdinClosed) {
  await gateway.close()
} else {
  stopServer = await serveGateway(gateway, Number(process.env.HACHIMI_PORT ?? 8787))
  if (stdinClosed) stopServer()
}
