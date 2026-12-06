import { voiceConfigPatchSchema, voiceConfigResponseSchema } from '@hachimi/protocol'
import type { VoiceConfigPatch, VoiceConfigResponse, VoiceUpstreamProvider } from '@hachimi/protocol'

export function voiceApi(request: (path: string, options?: { method?: string; body?: object; timeoutMs?: number }) => Promise<unknown>) {
  return {
    getConfig: async (): Promise<VoiceConfigResponse> =>
      voiceConfigResponseSchema.parse(await request('voice/config')),
    patchConfig: async (patch: VoiceConfigPatch): Promise<VoiceConfigResponse> =>
      voiceConfigResponseSchema.parse(await request('voice/config', {
        method: 'PATCH',
        body: voiceConfigPatchSchema.parse(patch),
      })),
    deleteKey: async (provider: VoiceUpstreamProvider): Promise<VoiceConfigResponse> =>
      voiceConfigResponseSchema.parse(await request('voice/config/key?' + new URLSearchParams({ provider }), {
        method: 'DELETE',
      })),
  }
}

export type VoiceApi = ReturnType<typeof voiceApi>
