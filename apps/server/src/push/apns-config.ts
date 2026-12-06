import { readFileSync } from 'node:fs'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { createApnsClient, validateLocalApnsUrl } from './apns.ts'

export function apnsFromEnvironment(env: NodeJS.ProcessEnv, isolated: boolean, outbound?: OutboundHttp) {
  const url = env.HACHIMI_APNS_URL
  if (isolated) {
    if (!url) throw new Error('隔离模式必须配置本机 APNs 替身')
    return createApnsClient({ mode: 'isolated', url: validateLocalApnsUrl(url), topic: 'com.hachimiagent.app' })
  }
  if (url !== undefined) throw new Error('APNs 本机替身仅可用于隔离模式')
  const { HACHIMI_APNS_KEY_ID: keyId, HACHIMI_APNS_TEAM_ID: teamId,
    HACHIMI_APNS_KEY_PATH: keyPath, HACHIMI_APNS_TOPIC: topic } = env
  if ([keyId, teamId, keyPath, topic].every((value) => value === undefined)) return
  if (!keyId || !teamId || !keyPath || !topic) throw new Error('APNs 配置不完整')
  const mode = env.HACHIMI_APNS_ENV ?? 'production'
  if (mode !== 'production' && mode !== 'sandbox') throw new Error('APNs 环境无效')
  return createApnsClient({ mode, topic, credentials: { teamId, keyId, privateKey: readFileSync(keyPath, 'utf8') } }, Date.now, outbound)
}
