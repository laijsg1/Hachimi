import { startComposioMock } from './server.ts'

async function main() {
  const brokerPort = Number(process.env.COMPOSIO_MOCK_BROKER_PORT ?? '0') || 0
  const controlPort = Number(process.env.COMPOSIO_MOCK_CONTROL_PORT ?? '0') || 0
  const syntheticGithubTools = Number(process.env.COMPOSIO_MOCK_SYNTHETIC_GITHUB_TOOLS ?? '0') || 0
  const registrationToken = process.env.COMPOSIO_MOCK_REGISTRATION_TOKEN?.trim() || undefined

  const server = await startComposioMock({
    brokerPort,
    controlPort,
    syntheticGithubTools,
    registrationToken,
  })

  process.stdout.write(JSON.stringify({
    brokerUrl: server.brokerUrl,
    controlUrl: server.controlUrl,
    upstreamUrl: server.upstreamUrl,
  }) + '\n')

  const shutdown = () => {
    void server.close().finally(() => process.exit(0))
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

void main()
