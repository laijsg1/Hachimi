import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const { HACHIMI_GATEWAY_URL = 'http://127.0.0.1:8787' } = loadEnv(mode, process.cwd(), 'HACHIMI_')
  return {
    plugins: [tailwindcss()],
    server: {
      proxy: {
        '/api': { target: HACHIMI_GATEWAY_URL },
        '/ws': { target: HACHIMI_GATEWAY_URL, ws: true },
      },
    },
  }
})
