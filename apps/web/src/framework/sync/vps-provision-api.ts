import { vpsProvisionEventSchema, vpsProvisionRequestSchema } from '@hachimi/protocol'
import type { VpsProvisionRequest, VpsProvisionStage } from '@hachimi/protocol'
import { getResolvedLocale, t } from '../i18n/index.ts'
import { desktopRuntime } from '../native/desktop-runtime.ts'

const endpoint = '/api/local/vps-provision'
const requestOptions = { credentials: 'same-origin', redirect: 'error', cache: 'no-store' } as const

export async function localVpsProvisionAvailable(signal: AbortSignal) {
  if (desktopRuntime().isDesktop) return true
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(globalThis.location.hostname)) return false
  try {
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(2500)])
    const response = await fetch(endpoint, {
      ...requestOptions,
      signal: lifetime,
      headers: { accept: 'application/json', 'Accept-Language': getResolvedLocale() },
    })
    return response.ok && (await response.json() as { available?: boolean }).available === true
  } catch {
    return false
  }
}

export async function provisionVps(input: VpsProvisionRequest, progress: (stage: VpsProvisionStage) => void, signal: AbortSignal) {
  const result = vpsProvisionRequestSchema.safeParse(input)
  if (!result.success) throw new Error(result.error.issues[0]?.message ?? t('pairing.vps.error.invalidConfig'))
  const desktop = desktopRuntime()
  if (desktop.isDesktop) {
    if (!desktop.provisionVps) throw new Error(t('pairing.vps.error.unsupportedMac'))
    try {
      return await desktop.provisionVps(result.data, progress)
    } catch (error) {
      throw new Error(typeof error === 'string' ? error : t('pairing.vps.error.failed'))
    }
  }
  const response = await fetch(endpoint, {
    ...requestOptions,
    signal,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hachimi-local': 'provision-vps',
      'Accept-Language': getResolvedLocale(),
    },
    body: JSON.stringify(result.data),
  })
  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('application/x-ndjson')) {
    throw new Error(t('pairing.vps.error.localUnavailable'))
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  try {
    for (;;) {
      const item = await reader.read()
      if (item.done) throw new Error(t('pairing.vps.error.noPairingCode'))
      pending += item.value
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        const event = vpsProvisionEventSchema.parse(JSON.parse(line))
        if ('error' in event) throw new Error(event.error)
        if ('pairing' in event) return event.pairing
        progress(event.stage)
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
