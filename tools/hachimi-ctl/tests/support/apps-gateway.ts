import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { IsolatedServerOptions } from '../../src/isolated-process.ts'

export async function appsGateway(root: string, provider: string, callback?: string, ambientClock?: string): Promise<IsolatedServerOptions> {
  const keys = join(root, 'vault.keys.json')
  await writeFile(keys, JSON.stringify({ currentKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  return { serverEntry: new URL('./apps-gateway-entry.ts', import.meta.url), serverArgs: callback ? [keys, provider, '', callback, ambientClock ?? ''] : [keys, provider] }
}
