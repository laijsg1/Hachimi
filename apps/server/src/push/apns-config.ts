import { readFileSync } from 'node:fs'
import { createApnsClient, validateLocalApnsUrl } from './apns.ts'

export function apnsFromEnvironment(env: NodeJS.ProcessEnv, isolated: boolean) {
  const url = env.HACHIMI_APNS_URL
  if (isolated || url !== undefined) {
    if (!url) throw new Error('隔离模式必须配置本机 APNs 替身')
    return createApnsClient({ mode: 'isolated', url: validateLocalApnsUrl(url), topic: 'local.hachimi' })
  }
  const { HACHIMI_APNS_KEY_ID: keyId, HACHIMI_APNS_TEAM_ID: teamId,
    HACHIMI_APNS_KEY_PATH: keyPath, HACHIMI_APNS_TOPIC: topic } = env
  if ([keyId, teamId, keyPath, topic].every((value) => value === undefined)) return
  if (!keyId || !teamId || !keyPath || !topic) throw new Error('APNs 配置不完整')
  const mode = env.HACHIMI_APNS_ENV ?? 'production'
  if (mode !== 'production' && mode !== 'sandbox') throw new Error('APNs 环境无效')
  return createApnsClient({ mode, topic, credentials: { teamId, keyId, privateKey: readFileSync(keyPath, 'utf8') } })
}
