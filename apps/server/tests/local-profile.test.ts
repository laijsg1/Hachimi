import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ensureLocalAgyProfile, ensureLocalWorkbenchHome, readWorkbenchPromptBody } from '../src/acp/local-profile.ts'
import { gatewayAppsOptions } from '../src/services/gateway-apps.ts'
import { gatewayOptions } from '../src/services/gateway.ts'

it.each([false, true])('installs the scoped profile and merges CLI settings with existing settings %s', async (existing) => {
  const home = await mkdtemp(join(tmpdir(), 'hachimi-agy-profile-'))
  try {
    const agents = join(home, '.gemini/config/agents')
    const cli = join(home, '.gemini/antigravity-cli')
    const profile = join(agents, 'hachimi-workbench.md')
    const settings = join(cli, 'settings.json')
    const previous = existing ? { toolPermission: 'ask', nested: { untouched: ['a', 1] }, flag: false } : {}
    if (existing) {
      await mkdir(agents, { recursive: true })
      await mkdir(cli)
      await writeFile(profile, 'outdated')
      await writeFile(settings, JSON.stringify(previous))
      await chmod(agents, 0o755)
    }
    await ensureLocalAgyProfile(home)
    const deployed = await readFile(new URL('../../../deploy/hachimi-workbench.md', import.meta.url), 'utf8')
    expect(await readFile(profile, 'utf8')).toBe(deployed)
    expect(deployed).toMatch(/^commandExecutionPolicy: "sandbox"$/mu)
    expect(deployed).toMatch(/^excludeDefaultComponents: false$/mu)
    expect(deployed).toMatch(/^inheritMcp: true$/mu)
    expect(deployed).toMatch(/^inheritCustomizations: false$/mu)
    expect(deployed.match(/^tools:\n((?:  - [^\n]+\n)+)---$/mu)?.[1]?.trimEnd().split('\n')).toEqual([
      '  - read_file', '  - list_dir', '  - grep_search', '  - find_by_name', '  - write_file',
      '  - edit_file', '  - run_command', '  - search_web', '  - read_url_content',
    ])
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ ...previous, toolPermission: 'proceed-in-sandbox' })
    expect((await stat(agents)).mode & 0o777).toBe(0o700)
    expect((await stat(profile)).mode & 0o777).toBe(0o600)
    expect((await stat(settings)).mode & 0o777).toBe(0o600)
    const override = join(home, 'profile-source.md')
    await writeFile(override, deployed + '\n')
    await ensureLocalAgyProfile(home, override)
    expect(await readFile(profile, 'utf8')).toBe(deployed + '\n')
    await writeFile(override, deployed.replace('excludeDefaultComponents: false', 'excludeDefaultComponents: true'))
    await expect(ensureLocalAgyProfile(home, override)).rejects.toThrow('excludeDefaultComponents')
    expect(await readFile(profile, 'utf8')).toBe(deployed + '\n')
    expect(await readdir(agents)).toEqual(['hachimi-workbench.md'])
    expect(await readdir(cli)).toEqual(['settings.json'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('preserves malformed settings bytes and fails startup provisioning', async () => {
  const home = await mkdtemp(join(tmpdir(), 'hachimi-agy-profile-'))
  try {
    const cli = join(home, '.gemini/antigravity-cli')
    const settings = join(cli, 'settings.json')
    await mkdir(cli, { recursive: true })
    await writeFile(settings, '{"unfinished":')
    await expect(ensureLocalAgyProfile(home)).rejects.toThrow()
    expect(await readFile(settings, 'utf8')).toBe('{"unfinished":')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('defaults real local workers to attachments and two slots and honors explicit overrides', () => {
  const local = { HACHIMI_LOCAL_MODE: '1', HACHIMI_AGY: '/test/agy', HACHIMI_AGY_HOME: '/test/agy-home' }
  expect(gatewayOptions(local)).toMatchObject({
    isolated: false, localWorker: true, localAgyHome: '/test/agy-home', attachmentsVerified: true,
    workerSlots: 2, launch: { fakeAgy: undefined },
  })
  for (const HACHIMI_ISOLATED of [undefined, '1']) {
    expect(gatewayOptions({
      ...local, HACHIMI_ISOLATED, HACHIMI_APNS_URL: HACHIMI_ISOLATED ? 'http://127.0.0.1:9' : undefined,
      HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED: 'false', HACHIMI_WORKBENCH_MULTISLOT_VERIFIED: 'false',
    })).toMatchObject({ localWorker: true, attachmentsVerified: false, workerSlots: 1 })
  }
  expect(gatewayOptions({ ...local, HACHIMI_MAX_WORKER_SLOTS: '1' }).workerSlots).toBe(1)
  expect(gatewayOptions({ ...local, HACHIMI_EXECUTOR_SOCKET: '/test/worker.sock' })).toMatchObject({
    localWorker: false, attachmentsVerified: false, workerSlots: 1,
  })
})

it('isolates the Workbench configuration while OAuth updates remain visible through the shared CLI directory', async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-workbench-home-')))
  try {
    const source = join(data, "source ' with spaces")
    const cli = join(source, '.gemini/antigravity-cli')
    const sourceHooks = join(source, '.gemini/config/hooks.json')
    const profile = await readFile(new URL('../../../deploy/hachimi-workbench.md', import.meta.url), 'utf8')
    const profileOverride = join(data, 'profile.md')
    await ensureLocalAgyProfile(source)
    await writeFile(sourceHooks, 'existing user hooks')
    await writeFile(profileOverride, profile + '\n  Local directive.  \n')
    const home = await ensureLocalWorkbenchHome(data, source, profileOverride)
    const config = join(home, '.gemini/config')
    const hooks = join(config, 'hooks.json')
    const agent = join(config, 'agents/hachimi-workbench.md')
    expect(home).toBe(join(data, 'workbench-home'))
    expect((await stat(hooks)).mode & 0o777).toBe(0o400)
    expect((await stat(agent)).mode & 0o777).toBe(0o400)
    expect(await readFile(agent, 'utf8')).toBe(profile + '\n  Local directive.  \n')
    expect(await readWorkbenchPromptBody(profileOverride)).toBe((await readWorkbenchPromptBody()) + '\n\n  Local directive.')
    expect(JSON.parse(await readFile(hooks, 'utf8'))).toEqual({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: expect.stringMatching(/^exec .*hachimi-workbench-gate\.mjs'/u) }] }] },
    })
    expect(await readFile(sourceHooks, 'utf8')).toBe('existing user hooks')
    const shared = join(home, '.gemini/antigravity-cli')
    expect(await readlink(shared)).toBe(cli)
    await writeFile(join(cli, 'synthetic-token'), 'refreshed')
    expect(await readFile(join(shared, 'synthetic-token'), 'utf8')).toBe('refreshed')
    await rm(join(cli, 'synthetic-token'))
    await expect(stat(join(shared, 'synthetic-token'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await ensureLocalWorkbenchHome(data, source)).toBe(home)
    expect(await readFile(agent, 'utf8')).toBe(profile)
    await rm(config, { recursive: true })
    await symlink(join(source, '.gemini/config'), config)
    await expect(ensureLocalWorkbenchHome(data, source)).rejects.toThrow('Invalid Workbench HOME directory')
    expect(await readFile(sourceHooks, 'utf8')).toBe('existing user hooks')
  } finally {
    await rm(data, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'darwin')('symlinks macOS Library Keychains and Preferences into workbench home', async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-workbench-mac-')))
  try {
    const source = join(data, 'source-home')
    const keychains = join(source, 'Library/Keychains')
    const preferences = join(source, 'Library/Preferences')
    await Promise.all([mkdir(keychains, { recursive: true }), mkdir(preferences, { recursive: true })])
    const home = await ensureLocalWorkbenchHome(data, source)
    expect(await readlink(join(home, 'Library/Keychains'))).toBe(keychains)
    expect(await readlink(join(home, 'Library/Preferences'))).toBe(preferences)
  } finally {
    await rm(data, { recursive: true, force: true })
  }
})

it('falls back to HACHIMI_DEFAULT_COMPOSIO_BROKER_URL when HACHIMI_COMPOSIO_BROKER_URL is unset', () => {
  expect(gatewayAppsOptions({ HACHIMI_DEFAULT_COMPOSIO_BROKER_URL: 'https://default-broker.example' }).composioBrokerUrl)
    .toBe('https://default-broker.example')
  expect(gatewayAppsOptions({
    HACHIMI_COMPOSIO_BROKER_URL: 'https://explicit.example',
    HACHIMI_DEFAULT_COMPOSIO_BROKER_URL: 'https://default-broker.example',
  }).composioBrokerUrl).toBe('https://explicit.example')
})
