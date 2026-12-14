import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { agyAcpArgs } from '../src/acp/process-launcher.ts'
import { scopedWorkerArgs, seatbeltWorkerArgs } from '../src/acp/scoped-executor.ts'
import { routerAgentName, routerArgs, routerLaunchArgs, zeroToolAgentName } from '../src/acp/scoped-router.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))

describe('agy launch guard', () => {
  it('never passes --agent in worker or base router launch vectors, and passes role-specific --agent for coord and zero_tool', () => {
    for (const args of [agyAcpArgs, scopedWorkerArgs, seatbeltWorkerArgs, routerArgs]) {
      expect(args).not.toContain('--agent')
      expect(args.some((arg) => arg.startsWith('--agent='))).toBe(false)
    }
    expect(routerLaunchArgs('coord')).toEqual([...routerArgs, '--agent', routerAgentName])
    expect(routerLaunchArgs('coord', { mac: true })).toEqual([
      ...routerArgs.filter((arg) => arg !== '--sandbox'), '--agent', routerAgentName,
    ])
    expect(routerLaunchArgs('coord', { bwrap: true })).toEqual([
      ...routerArgs.filter((arg) => arg !== '--sandbox'), '--agent', routerAgentName,
    ])
    expect(routerLaunchArgs('coord', { bwrap: true })).not.toContain('--sandbox')
    expect(routerLaunchArgs('zero_tool')).toEqual([...routerArgs, '--agent', zeroToolAgentName])
    expect(routerLaunchArgs('zero_tool', { mac: true })).toEqual([
      ...routerArgs.filter((arg) => arg !== '--sandbox'), '--agent', zeroToolAgentName,
    ])
    expect(routerLaunchArgs('zero_tool', { bwrap: true })).toEqual([
      ...routerArgs.filter((arg) => arg !== '--sandbox'), '--agent', zeroToolAgentName,
    ])
  })

  it('never passes --agent in systemd units or ACP launcher source files outside scoped-router.ts', async () => {
    const systemdDir = join(root, 'deploy/systemd')
    const acpDir = join(root, 'apps/server/src/acp')
    const files = [
      ...(await readdir(systemdDir)).filter((name) => name.endsWith('.service')).map((name) => join(systemdDir, name)),
      ...(await readdir(acpDir)).filter((name) => name.endsWith('.ts') && name !== 'scoped-router.ts').map((name) => join(acpDir, name)),
    ]
    for (const file of files) {
      const text = await readFile(file, 'utf8')
      expect(text, file).not.toMatch(/--agent\b/u)
    }
  })
})
