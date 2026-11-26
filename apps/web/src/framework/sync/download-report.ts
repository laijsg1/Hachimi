import { gatewayOrigin } from '../storage.ts'
import type { Connection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'

export async function downloadReport({ serverUrl, bearerToken }: Connection, name: string) {
  const blob = await createGatewayApi(gatewayOrigin(serverUrl), bearerToken, AbortSignal.timeout(10_000)).report(name)
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  requestAnimationFrame(() => URL.revokeObjectURL(url))
}
