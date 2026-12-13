import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { outboundUrl } from '../security/outbound-http.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { createApnsClient, validateLocalApnsUrl } from './apns.ts'
import type { ApnsClient } from './apns.ts'

export type ResolvedPushConfig =
  | { mode: 'isolated'; client: ApnsClient }
  | { mode: 'direct'; client: ApnsClient; keyPath: string }
  | { mode: 'relay'; url: string; registrationToken?: string }
  | { mode: 'disabled' }
  | { mode: 'unconfigured' }

export function validatePushRelayUrl(raw: string): string {
  const url = URL.parse(raw)
  if (!url || (raw !== url.origin && raw !== url.origin + '/')) {
    throw new Error('push_relay_origin_invalid')
  }
  if (url.protocol === 'https:') {
    outboundUrl(url.origin)
    return url.origin
  }
  if (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)) {
    const portMatch = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/?$/u.exec(raw)
    if (portMatch && Number(portMatch[1]) <= 65535) {
      return url.origin
    }
  }
  throw new Error('push_relay_origin_invalid')
}

export function resolvePushConfig(
  env: NodeJS.ProcessEnv,
  isolated: boolean,
  outbound?: OutboundHttp,
): ResolvedPushConfig {
  const url = env.HACHIMI_APNS_URL
  if (isolated) {
    if (!url) throw new Error('隔离模式必须配置本机 APNs 替身')
    return {
      mode: 'isolated',
      client: createApnsClient({ mode: 'isolated', url: validateLocalApnsUrl(url), topic: 'com.hachimiagent.app' }),
    }
  }
  if (url !== undefined) throw new Error('APNs 本机替身仅可用于隔离模式')

  const {
    HACHIMI_APNS_KEY_ID: keyId,
    HACHIMI_APNS_TEAM_ID: teamId,
    HACHIMI_APNS_KEY_PATH: keyPath,
    HACHIMI_APNS_TOPIC: topic,
  } = env
  if (![keyId, teamId, keyPath, topic].every((value) => value === undefined)) {
    if (!keyId || !teamId || !keyPath || !topic) throw new Error('APNs 配置不完整')
    const mode = env.HACHIMI_APNS_ENV ?? 'production'
    if (mode !== 'production' && mode !== 'sandbox') throw new Error('APNs 环境无效')
    return {
      mode: 'direct',
      keyPath: resolve(keyPath),
      client: createApnsClient(
        { mode, topic, credentials: { teamId, keyId, privateKey: readFileSync(keyPath, 'utf8') } },
        Date.now,
        outbound,
      ),
    }
  }

  if (env.HACHIMI_APNS_ENV === 'sandbox' && env.HACHIMI_PUSH_RELAY_URL === undefined) {
    throw new Error('HACHIMI_APNS_ENV=sandbox 需配合自有 APNs 凭据或显式中转地址')
  }

  if (env.HACHIMI_PUSH_RELAY_URL !== undefined) {
    const explicit = env.HACHIMI_PUSH_RELAY_URL.trim()
    if (explicit === '' || explicit.toLowerCase() === 'off') {
      return { mode: 'disabled' }
    }
    return {
      mode: 'relay',
      url: validatePushRelayUrl(explicit),
      registrationToken: env.HACHIMI_PUSH_RELAY_REGISTRATION_TOKEN?.trim() || undefined,
    }
  }

  if (env.HACHIMI_DEFAULT_PUSH_RELAY_URL !== undefined) {
    const fallback = env.HACHIMI_DEFAULT_PUSH_RELAY_URL.trim()
    if (fallback === '') return { mode: 'unconfigured' }
    if (fallback.toLowerCase() === 'off') return { mode: 'disabled' }
    return {
      mode: 'relay',
      url: validatePushRelayUrl(fallback),
      registrationToken: env.HACHIMI_PUSH_RELAY_REGISTRATION_TOKEN?.trim() || undefined,
    }
  }

  return { mode: 'unconfigured' }
}

export function apnsFromEnvironment(env: NodeJS.ProcessEnv, isolated: boolean, outbound?: OutboundHttp) {
  const config = resolvePushConfig(env, isolated, outbound)
  return config.mode === 'isolated' || config.mode === 'direct' ? config.client : undefined
}
