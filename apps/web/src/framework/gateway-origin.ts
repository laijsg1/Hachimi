import { pairingOriginSchema } from '@hachimi/protocol'

export function gatewayOrigin(serverUrl: string, sameOrigin = globalThis.location?.origin) {
  const value = serverUrl.trim() || sameOrigin || ''
  const invalid = '远程网关必须使用 HTTPS'
  if (!/^https?:\/\/[^/@?#\\\s\p{Cc}]+\/?$/iu.test(value)) throw new Error(invalid)
  try {
    return pairingOriginSchema.parse(new URL(value).origin)
  } catch {
    throw new Error(invalid)
  }
}
