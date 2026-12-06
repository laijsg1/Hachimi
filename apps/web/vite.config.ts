import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const { HACHIMI_GATEWAY_URL = 'http://127.0.0.1:8787' } = loadEnv(mode, process.cwd(), 'HACHIMI_')
  const proxy = {
    '/api/local/vps-provision': {
      target: HACHIMI_GATEWAY_URL,
      bypass(request: { socket: { remoteAddress?: string } }) {
        if (request.socket.remoteAddress !== '127.0.0.1' && request.socket.remoteAddress !== '::1') return false
      },
    },
    '/api': { target: HACHIMI_GATEWAY_URL, ws: true },
    '/ws': { target: HACHIMI_GATEWAY_URL, ws: true },
  }
  return {
    plugins: [tailwindcss()],
    build: {
      assetsInlineLimit(filePath: string) {
        if (filePath.endsWith('voice-pcm-worklet.js')) return false
      },
    },
    server: { proxy },
    preview: { proxy },
  }
})
