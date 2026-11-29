import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { agyAcpArgs } from '../src/acp/process-launcher.ts'
import { scopedWorkerArgs, seatbeltWorkerArgs } from '../src/acp/scoped-executor.ts'
import { routerArgs } from '../src/acp/scoped-router.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))

describe('agy launch guard', () => {
  it('never passes --agent in any production agy launch argument vector', () => {
    for (const args of [agyAcpArgs, scopedWorkerArgs, seatbeltWorkerArgs, routerArgs]) {
      expect(args).not.toContain('--agent')
      expect(args.some((arg) => arg.startsWith('--agent='))).toBe(false)
    }
  })

  it('never passes --agent in systemd units or ACP launcher source files', async () => {
    const systemdDir = join(root, 'deploy/systemd')
    const acpDir = join(root, 'apps/server/src/acp')
    const files = [
      ...(await readdir(systemdDir)).filter((name) => name.endsWith('.service')).map((name) => join(systemdDir, name)),
      ...(await readdir(acpDir)).filter((name) => name.endsWith('.ts')).map((name) => join(acpDir, name)),
    ]
    for (const file of files) {
      const text = await readFile(file, 'utf8')
      expect(text, file).not.toMatch(/--agent\b/u)
    }
  })
})
