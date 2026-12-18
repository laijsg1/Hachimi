import { startComposioMock } from './composio-mock/server.ts'

function parsePort(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  if (!/^[1-9]\d{0,4}$/u.test(raw)) throw new Error(`invalid_port_${name}`)
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`invalid_port_${name}`)
  return value
}

export async function startAuditComposioMockDaemon(options?: {
  brokerPort?: number
  controlPort?: number
  controlToken?: string
}) {
  const brokerPort = options?.brokerPort ?? parsePort('HACHIMI_COMPOSIO_BROKER_PORT', 28791)
  const controlPort = options?.controlPort ?? parsePort('HACHIMI_COMPOSIO_CONTROL_PORT', 28792)
  const controlToken = (options?.controlToken ?? process.env.HACHIMI_COMPOSIO_CONTROL_TOKEN ?? '').trim()
  if (brokerPort !== 0 && brokerPort === controlPort) throw new Error('broker_and_control_ports_must_differ')
  if (controlToken.length < 16) throw new Error('HACHIMI_COMPOSIO_CONTROL_TOKEN_required')

  const mock = await startComposioMock({
    brokerPort,
    controlPort,
    controlAuthToken: controlToken,
  })

  return {
    brokerPort: Number(new URL(mock.brokerUrl).port),
    controlPort: Number(new URL(mock.controlUrl).port),
    brokerUrl: mock.brokerUrl,
    controlUrl: mock.controlUrl,
    close: mock.close,
  }
}

if (import.meta.main) {
  const daemon = await startAuditComposioMockDaemon()
  process.stdout.write(JSON.stringify({
    ok: true,
    brokerPort: daemon.brokerPort,
    controlPort: daemon.controlPort,
  }) + '\n')

  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    void daemon.close().finally(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
