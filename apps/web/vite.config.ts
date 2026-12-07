import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv } from 'vite'

function readAppVersion() {
  for (const relativePath of ['../desktop/src-tauri/tauri.conf.json', './package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')) as { version?: string }
      if (typeof parsed.version === 'string' && parsed.version) return parsed.version
    } catch {
      // Fall back when apps/desktop is omitted (e.g. isolated VPS updater web prebuilds).
    }
  }
  return '0.1.0'
}

const appVersion = readAppVersion()

export default defineConfig(({ mode }) => {
  const { HACHIMI_GATEWAY_URL = 'http://127.0.0.1:8787' } = loadEnv(mode, process.cwd(), 'HACHIMI_')
  const proxy = {
    '/api': { target: HACHIMI_GATEWAY_URL, ws: true },
    '/ws': { target: HACHIMI_GATEWAY_URL, ws: true },
  }
  return {
    define: {
      __HACHIMI_APP_VERSION__: JSON.stringify(appVersion),
    },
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
