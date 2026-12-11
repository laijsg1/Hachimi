import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ensureLocalAgyProfile, ensureLocalWorkbenchHome, readWorkbenchPromptBody } from '../src/acp/local-profile.ts'
import { prepareWorkerHome } from '../src/acp/worker-home-profile.ts'
import { ensureSymlink } from '../src/acp/router-credentials.ts'
import { gatewayAppsOptions } from '../src/services/gateway-apps.ts'
import { gatewayOptions } from '../src/services/gateway.ts'

it.each([false, true])('merges CLI settings without writing host workbench profile (existing=%s)', async (existing) => {
  const home = await mkdtemp(join(tmpdir(), 'hachimi-agy-profile-'))
  try {
    const cli = join(home, '.gemini/antigravity-cli')
    const settings = join(cli, 'settings.json')
    const previous = existing ? { toolPermission: 'ask', nested: { untouched: ['a', 1] }, flag: false } : {}
    if (existing) {
      await mkdir(cli, { recursive: true })
      await writeFile(settings, JSON.stringify(previous))
    }
    await ensureLocalAgyProfile(home)
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({ ...previous, toolPermission: 'proceed-in-sandbox' })
    expect((await stat(settings)).mode & 0o777).toBe(0o600)
    await expect(stat(join(home, '.gemini/config/agents/hachimi-workbench.md'))).rejects.toMatchObject({ code: 'ENOENT' })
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

it('defaults real local and socket workers to dynamic memory-based concurrency and honors explicit overrides', () => {
  const local = { HACHIMI_LOCAL_MODE: '1', HACHIMI_AGY: '/test/agy', HACHIMI_AGY_HOME: '/test/agy-home' }
  expect(gatewayOptions(local)).toMatchObject({
    isolated: false, localWorker: true, localAgyHome: '/test/agy-home', attachmentsVerified: true,
    workerSlots: undefined, launch: { fakeAgy: undefined },
  })
  for (const HACHIMI_ISOLATED of [undefined, '1']) {
    expect(gatewayOptions({
      ...local, HACHIMI_ISOLATED, HACHIMI_APNS_URL: HACHIMI_ISOLATED ? 'http://127.0.0.1:9' : undefined,
      HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED: 'false', HACHIMI_WORKBENCH_MULTISLOT_VERIFIED: 'false',
    })).toMatchObject({ localWorker: true, attachmentsVerified: false, workerSlots: 1 })
  }
  expect(gatewayOptions({ ...local, HACHIMI_MAX_WORKER_SLOTS: '1' }).workerSlots).toBe(1)
  expect(gatewayOptions({ ...local, HACHIMI_MAX_WORKER_SLOTS: '6' }).workerSlots).toBe(6)
  expect(gatewayOptions({ ...local, HACHIMI_EXECUTOR_SOCKET: '/test/worker.sock' })).toMatchObject({
    localWorker: false, attachmentsVerified: false, workerSlots: undefined,
  })
  expect(gatewayOptions({ ...local, HACHIMI_EXECUTOR_SOCKET: '/test/worker.sock', HACHIMI_WORKBENCH_MULTISLOT_VERIFIED: 'false' }).workerSlots).toBe(1)
})

it('isolates the Workbench configuration and copies only the current OAuth material on preparation', async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-workbench-home-')))
  try {
    const source = join(data, "source ' with spaces")
    const cli = join(source, '.gemini/antigravity-cli')
    const sourceHooks = join(source, '.gemini/config/hooks.json')
    const profile = await readFile(new URL('../../../deploy/hachimi-workbench.md', import.meta.url), 'utf8')
    const profileOverride = join(data, 'profile.md')
    await ensureLocalAgyProfile(source)
    await mkdir(join(source, '.gemini/config'), { recursive: true })
    await writeFile(sourceHooks, 'existing user hooks')
    await writeFile(profileOverride, profile + '\n  Local directive.  \n')
    const invalidOverride = join(data, 'invalid-profile.md')
    await writeFile(invalidOverride, profile.replace('excludeDefaultComponents: false', 'excludeDefaultComponents: true'))
    await expect(ensureLocalWorkbenchHome(data, source, invalidOverride)).rejects.toThrow('excludeDefaultComponents')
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
    const privateCli = join(home, '.gemini/antigravity-cli')
    const token = 'antigravity-oauth-token'
    expect((await lstat(privateCli)).isDirectory()).toBe(true)
    await mkdir(join(cli, 'conversations'))
    await writeFile(join(cli, token), 'synthetic-refresh', { mode: 0o600 })
    await ensureLocalWorkbenchHome(data, source)
    expect(await readFile(join(privateCli, token), 'utf8')).toBe('synthetic-refresh')
    expect((await stat(join(privateCli, token))).mode & 0o777).toBe(0o400)
    await expect(stat(join(privateCli, 'conversations'))).rejects.toMatchObject({ code: 'ENOENT' })
    await rm(join(cli, token))
    expect(await ensureLocalWorkbenchHome(data, source)).toBe(home)
    await expect(stat(join(privateCli, token))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(agent, 'utf8')).toBe(profile)
    const workbenchSettings = JSON.parse(await readFile(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8'))
    expect(workbenchSettings).toEqual({
      toolPermission: 'proceed-in-sandbox',
      permissions: { allow: ['read_url(*)'] },
    })

    // Idempotent merge preserves existing deny rules & extra keys in workbench-home without touching sourceHome!
    await rm(join(home, '.gemini/antigravity-cli/settings.json'), { force: true })
    await writeFile(join(home, '.gemini/antigravity-cli/settings.json'), JSON.stringify({
      toolPermission: 'ask',
      customFlag: true,
      permissions: { allow: ['custom(*)'], deny: ['run_command(rm *)'] },
    }), { mode: 0o600 })
    await ensureLocalWorkbenchHome(data, source)
    expect(JSON.parse(await readFile(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8'))).toEqual({
      toolPermission: 'proceed-in-sandbox',
      customFlag: true,
      permissions: { allow: ['custom(*)', 'read_url(*)'], deny: ['run_command(rm *)'] },
    })
    expect(JSON.parse(await readFile(join(cli, 'settings.json'), 'utf8'))).toEqual({ toolPermission: 'proceed-in-sandbox' })

    const preparedWorker = join(data, 'prepared-worker')
    await prepareWorkerHome(preparedWorker, source)
    expect(JSON.parse(await readFile(join(preparedWorker, '.gemini/antigravity-cli/settings.json'), 'utf8'))).toEqual({
      toolPermission: 'proceed-in-sandbox',
      permissions: { allow: ['read_url(*)'] },
    })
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

it('replaces legacy real directories and regular files with symlinks inside sandbox home without EINVAL/EISDIR', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-symlink-replace-')))
  try {
    const sandbox = join(root, 'workbench-home')
    const target = join(root, 'shared-cli')
    const nested = join(sandbox, '.gemini/antigravity-cli')
    await Promise.all([mkdir(join(nested, 'sub'), { recursive: true }), mkdir(target)])
    await writeFile(join(nested, 'sub/legacy.txt'), 'legacy')
    await ensureSymlink(target, nested, sandbox)
    expect((await lstat(nested)).isSymbolicLink()).toBe(true)
    expect(await readlink(nested)).toBe(target)

    const fileLink = join(sandbox, '.gemini/settings-link')
    await writeFile(fileLink, 'legacy-file')
    await ensureSymlink(target, fileLink, sandbox)
    expect((await lstat(fileLink)).isSymbolicLink()).toBe(true)
    expect(await readlink(fileLink)).toBe(target)
    await ensureSymlink(target, fileLink, sandbox)

    const outside = join(root, 'outside-dir')
    await mkdir(outside)
    await expect(ensureSymlink(target, outside, sandbox)).rejects.toThrow('Invalid sandbox symlink path')
    await expect(ensureSymlink(target, outside)).rejects.toThrow('Invalid sandbox symlink path')
    expect((await lstat(outside)).isDirectory()).toBe(true)

    const data = join(root, 'data')
    const sourceHome = join(root, 'source')
    await Promise.all([
      mkdir(join(data, 'workbench-home/.gemini/antigravity-cli/old'), { recursive: true }),
      mkdir(join(sourceHome, '.gemini/antigravity-cli'), { recursive: true }),
    ])
    await writeFile(join(data, 'workbench-home/.gemini/antigravity-cli/old/file'), 'stale')
    const workbenchHome = await ensureLocalWorkbenchHome(data, sourceHome)
    expect((await lstat(join(workbenchHome, '.gemini/antigravity-cli'))).isDirectory()).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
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
