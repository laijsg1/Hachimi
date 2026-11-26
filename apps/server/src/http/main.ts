import { createGateway, gatewayOptions } from '../services/gateway.ts'
import { serveGateway } from './gateway-server.ts'

const gateway = await createGateway(gatewayOptions(process.env))
await serveGateway(gateway, Number(process.env.HACHIMI_PORT ?? 8787))
