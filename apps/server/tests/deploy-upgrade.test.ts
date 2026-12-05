import { mkdtemp, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runIsolatedCommand } from '../../../tools/hachimi-ctl/src/isolated-process.ts'

const deploy = fileURLToPath(new URL('../../../deploy/', import.meta.url))
const env = { PATH: process.env.PATH, LANG: 'C' }

it('repairs permissions and missing or stale links on a previously installed workbench home', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-deploy-workbench-'))
  const home = join(root, 'workbench-home')
  const profile = join(root, 'managed-profile')
  const cli = join(root, 'shared-cli')
  const config = join(home, '.gemini/config')
  const agents = join(config, 'agents')
  const ownership = join(root, 'ownership')
  try {
    await Promise.all([mkdir(agents, { recursive: true }), mkdir(profile), mkdir(cli)])
    await writeFile(join(profile, 'hooks.json'), '{}')
    await writeFile(join(agents, 'hachimi-workbench.md'), 'stale profile')
    await mkdir(join(home, '.gemini/antigravity-cli/legacy'), { recursive: true })
    await writeFile(join(home, '.gemini/antigravity-cli/legacy/state'), 'old')
    await mkdir(join(config, 'hooks.json'), { recursive: true })
    await writeFile(join(home, 'existing-state'), 'keep')
    const repair = async () => runIsolatedCommand('/bin/bash', ['-ec', `
      source "$1/setup-agy-sandbox.sh"
      ownership=$5
      chown() { printf '%s %s\\n' "$1" "$2" >> "$ownership"; }
      repair_workbench_home "$2" "$3" "$4"
    `, 'repair', deploy, home, profile, cli, ownership], { env })
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await repair()
      expect(result.exitCode, result.errors).toBe(0)
      expect((await stat(home)).mode & 0o777).toBe(0o700)
      for (const path of [join(home, '.gemini'), config, agents]) expect((await stat(path)).mode & 0o777).toBe(0o750)
      expect(await readlink(join(config, 'hooks.json'))).toBe(join(profile, 'hooks.json'))
      expect(await readlink(join(agents, 'hachimi-workbench.md'))).toBe(join(profile, 'hachimi-workbench.md'))
      expect(await readlink(join(home, '.gemini/antigravity-cli'))).toBe(cli)
      expect(await readFile(join(home, 'existing-state'), 'utf8')).toBe('keep')
    }
    const expected = ['root:hachimi-agent ' + home, ...[join(home, '.gemini'), config, agents].map((path) => 'root:hachimi-agent ' + path),
      'hachimi-agent:hachimi-agent ' + home]
    expect((await readFile(ownership, 'utf8')).trim().split('\n')).toEqual([...expected, ...expected])
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('backfills the Tailscale callback and restarts once, preserving a configured callback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-deploy-tailscale-'))
  const config = join(root, 'gateway.env')
  const url = 'https://node-fixture.tailnet-fixture.ts.net'
  const restart = async () => runIsolatedCommand('/bin/bash', ['-ec', `
    source "$1/enable-tailscale.sh"
    systemctl() { printf '%s\\n' "$*"; }
    backfill_tailscale_oauth "$2" "$3"
  `, 'tailscale', deploy, config, url], { env })
  try {
    await writeFile(config, 'OTHER_SETTING=value\n', { mode: 0o600 })
    expect(await restart()).toEqual({ exitCode: 0, output: 'restart hachimi-gw.service', errors: '' })
    expect(await restart()).toEqual({ exitCode: 0, output: '', errors: '' })
    expect(await readFile(config, 'utf8')).toBe('OTHER_SETTING=value\n\nHACHIMI_OAUTH_REDIRECT_URI=' + url + '/mcp-oauth/callback\n')
    expect((await stat(config)).mode & 0o777).toBe(0o600)
    const explicit = 'HACHIMI_OAUTH_REDIRECT_URI=https://configured.example/mcp-oauth/callback\n'
    await writeFile(config, explicit)
    expect((await restart()).output).toBe('')
    expect(await readFile(config, 'utf8')).toBe(explicit)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('adds the project socket and migrates the generated Router default while preserving an explicit disable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-deploy-gateway-'))
  const config = join(root, 'gateway.env')
  const configure = async () => runIsolatedCommand('/bin/bash', ['-ec', `
    source "$1/setup-vps.sh"
    configure_gateway_env "$2" '' serve
  `, 'gateway', deploy, config], { env })
  const settings = 'HACHIMI_ROUTER_VERIFIED=false\nHACHIMI_ROUTER_ACP_SOCKET=/run/hachimi-acp/router.sock\n'
  try {
    for (const explicit of ['', 'HACHIMI_ROUTER_MODEL_COORDINATION=false\n']) {
      await writeFile(config, settings + explicit, { mode: 0o600 })
      const result = await configure()
      expect(result.exitCode, result.errors).toBe(0)
      const updated = await readFile(config, 'utf8')
      expect(updated).toContain('HACHIMI_ROUTER_VERIFIED=' + (explicit ? 'false' : 'true'))
      expect(updated).toContain('HACHIMI_PROJECT_EXECUTION_VERIFIED=true')
      expect(updated).toContain('HACHIMI_PROJECT_EXECUTOR_SOCKET=/run/hachimi-acp/project.sock')
      expect((await configure()).exitCode).toBe(0)
      expect(await readFile(config, 'utf8')).toBe(updated)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('repairs stale OAuth callback and domain on switch while preserving custom OAuth callbacks and 0600 mode', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-deploy-domain-drift-'))
  const config = join(root, 'gateway.env')
  const configure = async (domain: string, tailscaleMode: string) => runIsolatedCommand('/bin/bash', ['-ec', `
    source "$1/setup-vps.sh"
    configure_gateway_env "$2" "$3" "$4"
  `, 'gateway', deploy, config, domain, tailscaleMode], { env })
  try {
    // Switching from --tailscale (*.ts.net) to --public-ip 203.0.113.5
    await writeFile(config, 'HACHIMI_OAUTH_REDIRECT_URI=https://node-fixture.tailnet-fixture.ts.net/mcp-oauth/callback\n', { mode: 0o600 })
    const ipResult = await configure('203.0.113.5', '')
    expect(ipResult.exitCode, ipResult.errors).toBe(0)
    let updated = await readFile(config, 'utf8')
    expect(updated).toContain('HACHIMI_DOMAIN=203.0.113.5\n')
    expect(updated).toContain('HACHIMI_OAUTH_REDIRECT_URI=https://203.0.113.5/mcp-oauth/callback\n')
    expect(updated).not.toContain('ts.net')
    expect((await stat(config)).mode & 0o777).toBe(0o600)

    // Switching domainA -> domainB updates both HACHIMI_DOMAIN and HACHIMI_OAUTH_REDIRECT_URI
    const domainAResult = await configure('domain-a.example.com', '')
    expect(domainAResult.exitCode, domainAResult.errors).toBe(0)
    const domainBResult = await configure('domain-b.example.com', '')
    expect(domainBResult.exitCode, domainBResult.errors).toBe(0)
    updated = await readFile(config, 'utf8')
    expect(updated).toContain('HACHIMI_DOMAIN=domain-b.example.com\n')
    expect(updated).toContain('HACHIMI_OAUTH_REDIRECT_URI=https://domain-b.example.com/mcp-oauth/callback\n')
    expect(updated).not.toContain('domain-a.example.com')
    expect(updated).not.toContain('203.0.113.5')
    expect((await stat(config)).mode & 0o777).toBe(0o600)

    // Explicitly configured custom callback is preserved when domain changes
    await writeFile(
      config,
      'HACHIMI_DOMAIN=domain-b.example.com\nHACHIMI_OAUTH_REDIRECT_URI=https://custom.example/mcp-oauth/callback\n',
      { mode: 0o600 },
    )
    const customResult = await configure('domain-c.example.com', '')
    expect(customResult.exitCode, customResult.errors).toBe(0)
    updated = await readFile(config, 'utf8')
    expect(updated).toContain('HACHIMI_DOMAIN=domain-c.example.com\n')
    expect(updated).toContain('HACHIMI_OAUTH_REDIRECT_URI=https://custom.example/mcp-oauth/callback\n')
    expect((await stat(config)).mode & 0o777).toBe(0o600)
  } finally { await rm(root, { recursive: true, force: true }) }
})
