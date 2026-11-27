import {
  decodePairingBundle, deviceListResponseSchema, pairingCreateRequestSchema, pairingCreateResponseSchema,
  pairingRedeemRequestSchema, pairingRedeemResponseSchema,
} from '@hachimi/protocol'
import { gatewayOrigin } from '../gateway-origin.ts'
import type { ScopedConnection } from '../storage.ts'
import { connectionRequest, throwIfAborted, withRequestSignal } from './gateway-transport.ts'

export type PairingInput = ReturnType<typeof pairingCreateRequestSchema.parse>
export type PairingCode = ReturnType<typeof pairingCreateResponseSchema.parse>
export type DeviceInfo = ReturnType<typeof deviceListResponseSchema.parse>['devices'][number]

export function parsePairingInput(raw: string) {
  try {
    const { url, code, label } = decodePairingBundle(raw.trim())
    if (!code.trim()) throw new Error('缺少配对码')
    return { host: new URL(url).host, url, code, label }
  } catch {
    throw new Error('配对信息无效，请从 Hachimi 网关重新生成配对码')
  }
}

export async function redeemPairingCode(url: string, code: string, deviceName: string, signal?: AbortSignal) {
  const origin = gatewayOrigin(url)
  const body = pairingRedeemRequestSchema.parse({ code, deviceName: deviceName.trim() })
  if (!body.deviceName) throw new Error('请输入设备名称')
  let response: { ok: boolean; status: number; payload: unknown }
  try {
    response = await withRequestSignal([signal], 10000, async (lifetime) => {
      const result = await fetch(new URL('/api/pairing/redeem', origin), {
        method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
        redirect: 'error', credentials: 'omit', cache: 'no-store', signal: lifetime,
      })
      const payload: unknown = result.status === 429 ? undefined : await result.json().catch(() => undefined)
      return { ok: result.ok, status: result.status, payload }
    })
  } catch {
    throwIfAborted(signal)
    throw new Error('无法连接配对网关，请检查网络和网关地址后重试')
  }
  if (response.status === 429) throw new Error('配对尝试过于频繁，请稍后重试')
  const { payload } = response
  if (response.ok) {
    const result = pairingRedeemResponseSchema.safeParse(payload)
    if (result.success) return result.data
    throw new Error('网关返回的配对凭据无效')
  }
  if (payload && typeof payload === 'object' && 'error' in payload && payload.error === 'invalid_pairing') {
    throw new Error('配对码无效、已使用或已过期，请重新生成')
  }
  throw new Error('网关无法完成配对，请检查网关设置后重试')
}

export async function createPairingCode(connection: ScopedConnection, input: PairingInput, signal?: AbortSignal) {
  const request = connectionRequest(connection, signal)
  return pairingCreateResponseSchema.parse(await request('pairing/create', {
    method: 'POST', body: pairingCreateRequestSchema.parse(input),
  }))
}

export async function fetchDevices(connection: ScopedConnection, signal?: AbortSignal) {
  const request = connectionRequest(connection, signal)
  return deviceListResponseSchema.parse(await request('devices'))
}

export async function revokeDevice(connection: ScopedConnection, deviceId: string, signal?: AbortSignal) {
  if (!deviceId || deviceId === '.' || deviceId === '..') throw new Error('设备标识无效')
  const request = connectionRequest(connection, signal)
  await request('devices/' + encodeURIComponent(deviceId), { method: 'DELETE' })
}
