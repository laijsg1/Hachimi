import type { IncomingMessage, ServerResponse } from 'node:http'
import { voiceConfigPatchSchema, voiceUpstreamProviderSchema } from '@hachimi/protocol'
import type { AuthPrincipal } from '../services/auth.ts'
import { voiceConfigError } from '../services/voice-config.ts'
import type { VoiceService } from '../services/voice-session.ts'
import { readJson, RequestError, sendJson } from './json.ts'

export async function voiceRoute(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  voice: VoiceService,
  principal: AuthPrincipal,
) {
  const { pathname, searchParams } = url
  const { method } = request
  try {
    if (pathname === '/api/voice/config' && method === 'GET') {
      return sendJson(response, 200, voice.getConfig(principal))
    }
    if (pathname === '/api/voice/config' && method === 'PATCH') {
      if (principal.role !== 'owner') return sendJson(response, 403, { error: 'forbidden' })
      const patch = await readJson(request, voiceConfigPatchSchema)
      return sendJson(response, 200, voice.patchConfig(patch, principal))
    }
    if (pathname === '/api/voice/config/key' && method === 'DELETE') {
      if (principal.role !== 'owner') return sendJson(response, 403, { error: 'forbidden' })
      const providers = searchParams.getAll('provider')
      const parsed = providers.length === 1 ? voiceUpstreamProviderSchema.safeParse(providers[0]) : undefined
      if (!parsed?.success) throw new RequestError(400, '查询参数无效')
      return sendJson(response, 200, voice.deleteKey(parsed.data, principal))
    }
    return sendJson(response, 404, { error: '资源不存在' })
  } catch (error) {
    const failure = voiceConfigError(error)
    if (failure) return sendJson(response, failure.status, { error: failure.code })
    throw error
  }
}
