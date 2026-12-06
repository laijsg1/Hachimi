import { pairingOriginSchema } from '@hachimi/protocol'
import { t } from './i18n/index.ts'

export function gatewayOrigin(serverUrl: string, sameOrigin = globalThis.location?.origin) {
  const value = serverUrl.trim() || sameOrigin || ''
  const invalid = t('errors.httpsRequired')
  if (!/^https?:\/\/[^/@?#\\\s\p{Cc}]+\/?$/iu.test(value)) throw new Error(invalid)
  try {
    return pairingOriginSchema.parse(new URL(value).origin)
  } catch {
    throw new Error(invalid)
  }
}
