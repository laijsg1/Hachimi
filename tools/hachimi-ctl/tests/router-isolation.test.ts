import { addAbortListener, once } from 'node:events'
import { chmod, lstat, mkdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { launchAcpProcess } from '../../../apps/server/src/acp/process-launcher.ts'
import { RouterAcpExecutor } from '../../../apps/server/src/acp/router-acp-executor.ts'
import { agyCliDir, routerTokenName } from '../../../apps/server/src/acp/router-credentials.ts'
import { enforcesRouterSupervisorLabel } from '../../../apps/server/src/acp/router-vps.ts'
import { macRouterProfile, prepareRouterCwd, readRouterAgentProfile, routerGatePath, routerSeatbeltProfile } from '../../../apps/server/src/acp/router-profile.ts'
import { createRouterCoordServer } from '../../../apps/server/src/services/router-coord-server.ts'
import { createAgyAuth } from '../../../apps/server/src/services/agy-auth.ts'
import { createMemoryBudget, gatewayReserveBytes } from '../../../apps/server/src/services/memory-budget.ts'
import { createGateway } from '../../../apps/server/src/services/gateway.ts'
import { gatewayOptions } from '../../../apps/server/src/services/gateway-options.ts'
import { prepareRouterChannel } from '../../../apps/server/src/services/gateway-router.ts'
import { createIsolation, runIsolatedCommand } from '../src/isolated-process.ts'

const repo = fileURLToPath(new URL('../../..', import.meta.url))
const read = (path: string) => readFile(join(repo, path), 'utf8')
const mac = process.platform === 'darwin'
const synthetic = 'credential-fixture'

it('deploys a dedicated socket, read-only inputs and the restricted Router agent', async () => {
  const [unit, socket, setup, appArmor, bwrapLocal, sandbox, firewall, timer] = await Promise.all([
    read('deploy/systemd/hachimi-router.service'), read('deploy/systemd/hachimi-router.socket'), read('deploy/setup-vps.sh'),
    read('deploy/hachimi-agy.apparmor'), read('deploy/hachimi-bwrap-local.apparmor'), read('deploy/setup-agy-sandbox.sh'), read('deploy/setup-broker-firewall.sh'),
    read('deploy/systemd/hachimi-router-policy.timer'),
  ])
  expect(unit).toMatch(/^User=hachimi-router$/mu)
  expect(unit).toMatch(/^Group=hachimi-router$/mu)
  expect(unit).not.toMatch(/^SupplementaryGroups=/mu)
  expect(unit).toContain('InaccessiblePaths=/var/lib/hachimi/gateway /etc/hachimi/gateway /var/lib/hachimi/workspace /home /root')
  expect(unit).toContain('BindReadOnlyPaths=/var/lib/hachimi/router-credentials /var/lib/hachimi/router-empty')
  expect(unit).toContain('AppArmorProfile=hachimi-router-supervisor')
  expect(unit).toContain('setup-broker-firewall.sh --check-router')
  expect(socket).toContain('ListenStream=/run/hachimi-acp/router.sock')
  expect(socket).toContain('SocketMode=0600')
  expect(setup).toContain('useradd --system --user-group --home-dir /var/lib/hachimi/router-empty --shell /usr/sbin/nologin hachimi-router')
  expect(setup).toContain('-o root -g root -m 0555 /var/lib/hachimi/router-empty')
  expect(setup).toContain('HACHIMI_ROUTER_VERIFIED=false')
  expect(sandbox).toContain('"$directory/hachimi-router.md" /etc/hachimi/router/hachimi-router.md')
  expect(bwrapLocal.trim()).toBe('priority=10 /usr/local/bin/agy px -> &bwrap//&hachimi-agy,')
  expect(sandbox.indexOf('apparmor_parser --replace "$target_policy"'))
    .toBeLessThan(sandbox.indexOf('install_bwrap_local_apparmor "$bwrap_local_template"'))
  expect(sandbox.indexOf('install_bwrap_local_apparmor "$bwrap_local_template"'))
    .toBeLessThan(sandbox.indexOf('probe_apparmor_executor_bwrap "$bwrap_bin"'))
  expect(appArmor).toContain('px -> hachimi-router-supervisor//&hachimi-router-agy')
  expect(appArmor).toContain('signal (send, receive) peer=hachimi-router-agy//&hachimi-router-supervisor,')
  expect(appArmor).toContain('unix (send, receive) type=stream addr=none peer=(addr=none label=hachimi-router-agy//&hachimi-router-supervisor),')
  expect(appArmor).toContain('/sys/kernel/mm/transparent_hugepage/hpage_pmd_size r,')
  const [routerAgy, hook] = appArmor.split('profile hachimi-router-agy')[1]!.split('profile hachimi-router-hook')
  expect(routerAgy).not.toContain('allow all')
  expect(routerAgy).not.toMatch(/HACHIMI_NODE\s+r?ix/u)
  expect(routerAgy).toContain('@{HACHIMI_NODE} px -> hachimi-router-supervisor//&hachimi-router-agy//&hachimi-router-hook')
  expect(hook).toContain('@{HACHIMI_NODE} rmix')
  expect(hook).toContain('/etc/hachimi/router/tool-gate.mjs r')
  expect(hook).toContain('deny network,')
  for (const path of ['/run/hachimi-router', '/var/lib/hachimi', '/etc/hachimi/gateway', '/run/hachimi-acp']) {
    expect(hook).toContain('deny ' + path + '/** rwlkmx,')
  }
  expect(appArmor).toContain('deny /var/lib/hachimi/workbench-home/.gemini/config{,/**} wkl,')
  expect(appArmor).toContain('deny /etc/hachimi/agent/profiles{,/**} wkl,')
  expect(appArmor).toContain('deny /var/lib/hachimi/workspace/**/.agents/hooks.json rwklmx,')
  expect(appArmor).toContain('deny /var/lib/hachimi/workspace/**/.agents/ wkl,')
  expect(appArmor).not.toContain('deny /**/.agents/')
  expect(readRouterAgentProfile()).toContain('tools: []')
  expect(readRouterAgentProfile()).toContain('Proactively call `open_task_thread`')
  expect(readRouterAgentProfile()).not.toContain('wait for a new authenticated request')
  expect(firewall).toContain('fib daddr type local reject')
  expect(timer).toContain('OnUnitActiveSec=3s')
})

it('accepts direct and stacked enforced supervisor AppArmor labels and rejects unconfined or complain labels', () => {
  expect(enforcesRouterSupervisorLabel('hachimi-router-supervisor (enforce)\n')).toBe(true)
  expect(enforcesRouterSupervisorLabel('hachimi-router-supervisor//&unconfined (enforce)\0')).toBe(true)
  expect(enforcesRouterSupervisorLabel('unconfined//&hachimi-router-supervisor (enforce)')).toBe(true)
  expect(enforcesRouterSupervisorLabel('hachimi-router-supervisor (complain)')).toBe(false)
  expect(enforcesRouterSupervisorLabel('hachimi-router-supervisor//&unconfined (complain)')).toBe(false)
  expect(enforcesRouterSupervisorLabel('hachimi-router-supervisor (complain)//&other (enforce)')).toBe(false)
  expect(enforcesRouterSupervisorLabel('unconfined')).toBe(false)
  expect(enforcesRouterSupervisorLabel('unconfined (enforce)')).toBe(false)
})

it('installs and refreshes firewall rules, rejects overlapping ports and removes the receipt after live drift', async () => {
  const f = await createIsolation()
  try {
    const commands = [
      'source deploy/setup-broker-firewall.sh',
      'id() { case "$*" in "-u hachimi-agent") echo 210;; "-u hachimi-router") echo 211;; *) return 1;; esac; }',
      'sha256sum() { shasum -a 256; }',
      'nft() { case "$*" in "-f -") cat > "$ROUTER_TEST_RULES";; "-s -n list table inet hachimi_broker") cat "$ROUTER_TEST_RULES";; *) return 1;; esac; }',
      'export ROUTER_TEST_RULES="$1/transaction"',
      'apply_broker_firewall 19001 19002 "$1" ""',
      'apply_broker_firewall 19001 19002 "$1" --refresh-router',
      'grep -Eq "^19002 211 [a-f0-9]{64} proxy-only-v1$" "$1/hachimi-router-firewall"',
      "awk '{ print } /ip daddr 127[.]0[.]0[.]1 tcp dport 19002 accept/ { print \"        tcp dport 443 accept\" }' \"$ROUTER_TEST_RULES\" > \"$1/old-rules\"",
      'if (export ROUTER_TEST_RULES="$1/old-rules"; broker_rules_digest 19002); then exit 5; fi',
      'if apply_broker_firewall 19001 19001 "$1" ""; then exit 2; fi',
      'if apply_broker_firewall 19001 9223 "$1" ""; then exit 3; fi',
      'printf "\\nchanged\\n" >> "$ROUTER_TEST_RULES"',
      'if apply_broker_firewall 19001 19002 "$1" --refresh-router; then exit 4; fi',
      'test ! -e "$1/hachimi-router-firewall"',
    ].join('\n')
    const result = await runIsolatedCommand('/bin/bash', ['-c', commands, 'router-test', f.root], { cwd: repo })
    expect(result).toMatchObject({ exitCode: 0, errors: '' })
    const rules = await readFile(join(f.root, 'transaction'), 'utf8')
    expect(rules).toContain('meta skuid 211 jump router_output')
    expect(rules).toContain('ip daddr 127.0.0.1 tcp dport { 8787, 18789, 18790, 19002 } meta skuid 210 reject with tcp reset')
    expect(rules).toContain('ip6 daddr ::1 tcp dport { 8787, 18789, 18790, 19002 } meta skuid 210 reject with tcp reset')
    expect(rules).toContain('tcp dport { 18788, 9222, 9223, 5901 } reject')
    expect(rules).toContain('tcp dport 19001 reject')
    const routerOutput = rules.split('chain router_output {')[1]
    expect(routerOutput?.match(/^.* accept$/gmu)).toEqual(['        ip daddr 127.0.0.1 tcp dport 19002 accept'])
    expect(routerOutput).toMatch(/\n +reject\n +\}/u)
  } finally {
    await f.cleanup()
  }
})

it('leaves real ACP fail-closed without a matching signature or platform boundary', async () => {
  const f = await createIsolation()
  try {
    const data = join(f.root, 'data')
    await mkdir(data)
    const base = { HACHIMI_DATA_DIR: data, HACHIMI_AUTH_TOKEN: 'smoke', HACHIMI_DATABASE: f.database, HACHIMI_WORKSPACE: f.workspace,
      HACHIMI_AGY: f.executable, HACHIMI_AGY_HOME: f.environment.HOME, HACHIMI_LOCAL_MODE: '1', HACHIMI_ROUTER_MODEL_COORDINATION: 'true' }
    for (const env of [
      base, { ...base, HACHIMI_ROUTER_VERIFIED: 'true' },
      { ...base, HACHIMI_ROUTER_VERIFIED: 'true', HACHIMI_ROUTER_VERIFIED_FINGERPRINT: '0'.repeat(64) },
      { ...base, HACHIMI_ISOLATED: '1', HACHIMI_APNS_URL: 'http://127.0.0.1:1', HACHIMI_ROUTER_VERIFIED: 'true',
        HACHIMI_ROUTER_VERIFIED_FINGERPRINT: '0'.repeat(64) },
      { ...base, HACHIMI_ROUTER_MODEL_COORDINATION: 'false', HACHIMI_ROUTER_VERIFIED: 'true', HACHIMI_ROUTER_VERIFIED_FINGERPRINT: '0'.repeat(64) },
    ]) {
      const gateway = await createGateway(gatewayOptions(env))
      try {
        expect((await gateway.workbenchCapabilities(false)).routerModelCoordinationEnabled).toBe(false)
      } finally { await gateway.close() }
    }
  } finally { await f.cleanup() }
})

async function sandboxCommand(directory: string, home: string, cwd: string, executable: string, port: number, args: string[], deniedPorts: readonly number[] = [], stdin?: string) {
  const profile = join(directory, 'probe.sb')
  await writeFile(profile, routerSeatbeltProfile(executable, cwd, home, port, undefined, deniedPorts), { mode: 0o600 })
  const child = launchAcpProcess({ executable, args, cwd, home, seatbeltProfile: profile }, true)
  let output = ''
  let errors = ''
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString() })
  child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString() })
  child.stdin.end(stdin)
  const timeout = addAbortListener(AbortSignal.timeout(3000), () => { void child.stop() })
  try { return { ...await child.closed, output, errors } }
  finally { timeout[Symbol.dispose](); await child.stop() }
}

it.skipIf(!mac)('enables the signed Mac channel and closes it on binary or empty-directory drift', async () => {
  const f = await createIsolation()
  try {
    const home = await realpath(f.environment.HOME)
    await mkdir(agyCliDir(home), { recursive: true, mode: 0o700 })
    await writeFile(join(agyCliDir(home), routerTokenName), synthetic, { mode: 0o600 })
    const data = join(f.root, 'data')
    await mkdir(data)
    const platform = { directory: data, sourceHome: home, workerMode: 'local' as const, executable: f.executable }
    await expect(prepareRouterChannel({ ...platform, port: 8787, reservedPorts: [8787] })).rejects
      .toThrow('router_platform_unavailable')
    const probe = await prepareRouterChannel(platform)
    await probe.coord.close()
    const gateway = await createGateway(gatewayOptions({
      HACHIMI_AGY: f.executable, HACHIMI_AGY_HOME: home, HACHIMI_LOCAL_MODE: '1',
      HACHIMI_DATA_DIR: data, HACHIMI_AUTH_TOKEN: synthetic, HACHIMI_DATABASE: f.database, HACHIMI_WORKSPACE: f.workspace,
      HACHIMI_ROUTER_VERIFIED: 'true', HACHIMI_ROUTER_VERIFIED_FINGERPRINT: probe.fingerprint,
    }))
    try {
      expect((await gateway.workbenchCapabilities(false)).routerModelCoordinationEnabled).toBe(true)
      const cwd = join(data, 'router-empty')
      await chmod(cwd, 0o755)
      try { expect((await gateway.workbenchCapabilities(false)).routerModelCoordinationEnabled).toBe(false) }
      finally { await chmod(cwd, 0o555) }
      await writeFile(f.executable, 'changed')
      expect((await gateway.workbenchCapabilities(false)).routerModelCoordinationEnabled).toBe(false)
    } finally { await gateway.close() }
  } finally { await f.cleanup() }
})

it.skipIf(!mac)('enforces read and loopback boundaries in a real macOS Seatbelt process', async () => {
  const f = await createIsolation()
  const coord = await createRouterCoordServer()
  let hits = 0
  const denied = createServer((_request, response) => { hits++; response.end('forbidden') })
  denied.listen(0, '127.0.0.1')
  await once(denied, 'listening')
  try {
    const root = await realpath(f.root)
    const cwd = await prepareRouterCwd(root)
    const home = join(root, 'router-home')
    const inside = join(home, 'inside')
    const workspace = join(root, 'workspace', 'canary')
    const project = join(root, 'approved-project')
    const outside = join(root, 'home', 'canary')
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(project)])
    const projectCanary = join(project, 'canary')
    await Promise.all([
      writeFile(inside, 'allowed'), writeFile(outside, 'external-canary'), writeFile(workspace, 'workspace-canary'),
      writeFile(projectCanary, 'project-canary'),
    ])
    const link = join(home, 'link')
    await symlink(outside, link)
    expect(await sandboxCommand(root, home, cwd, '/bin/cat', coord.port, [inside])).toMatchObject({ code: 0, output: 'allowed' })
    for (const path of [workspace, projectCanary, outside, link]) {
      expect(await sandboxCommand(root, home, cwd, '/bin/cat', coord.port, [path])).toMatchObject({
        code: 1, output: '', errors: expect.stringMatching(/Operation not permitted|Permission denied/u),
      })
    }
    const address = denied.address()
    if (!address || typeof address === 'string') throw new Error('Probe address missing')
    const curl = (url: string) => sandboxCommand(root, home, cwd, '/usr/bin/curl', coord.port, ['-q', '-sS', '--noproxy', '*', '--max-time', '2', url], [address.port])
    await expect.poll(() => curl('http://127.0.0.1:' + coord.port + '/mcp'), { timeout: 2000, interval: 50 })
      .toMatchObject({ code: 0, output: expect.stringContaining('broker_grant_invalid') })
    for (const host of ['127.0.0.1', '[::ffff:127.0.0.1]', '203.0.113.1']) {
      const targetPort = host === '203.0.113.1' ? 80 : address.port
      const result = await curl('http://' + host + ':' + targetPort + '/mcp')
      expect(result).toMatchObject({ code: 7, output: '' })
    }
    expect(hits).toBe(0)
    expect(await readFile(outside, 'utf8')).toBe('external-canary')
  } finally {
    await Promise.all([coord.close(), f.cleanup(), new Promise<void>((resolve) => denied.close(() => resolve()))])
  }
})

it.skipIf(!mac)('runs the Node router gate under macOS Seatbelt with dynamic library access', async () => {
  const f = await createIsolation()
  const coord = await createRouterCoordServer()
  try {
    const root = await realpath(f.root)
    const cwd = await prepareRouterCwd(root)
    const home = join(root, 'router-home')
    await mkdir(home, { mode: 0o700 })
    const node = await realpath(process.execPath)
    const gate = routerGatePath()
    const allow = await sandboxCommand(root, home, cwd, node, coord.port, [gate], [], JSON.stringify({
      hookEventName: 'PreToolUse', toolCall: { name: 'mcp_hachimi_coord_dispatch_worker', args: {} },
    }))
    expect(allow).toMatchObject({ code: 0, errors: '', output: '{"decision":"allow"}\n' })
    const deny = await sandboxCommand(root, home, cwd, node, coord.port, [gate], [], JSON.stringify({
      hookEventName: 'PreToolUse', toolCall: { name: 'run_command', args: { command: 'id' } },
    }))
    expect(deny.code).toBe(0)
    expect(deny.errors).toBe('')
    expect(JSON.parse(deny.output)).toMatchObject({ decision: 'deny', reason: expect.any(String) })
  } finally {
    await Promise.all([coord.close(), f.cleanup()])
  }
})

it.skipIf(!mac)('revokes an active hot process on logout and removes its Mac credential copy immediately', async () => {
  const f = await createIsolation()
  const coord = await createRouterCoordServer()
  const budget = createMemoryBudget({ probe: () => ({ hostMemAvailable: gatewayReserveBytes + 2 * 1024 ** 3, cgroupAvailable: Infinity }) })
  let executor: RouterAcpExecutor | undefined
  let auth: ReturnType<typeof createAgyAuth> | undefined
  try {
    const root = await realpath(f.root)
    const sourceHome = join(root, 'home')
    const cli = agyCliDir(sourceHome)
    await mkdir(cli, { recursive: true, mode: 0o700 })
    await writeFile(join(cli, routerTokenName), synthetic, { mode: 0o600 })
    await writeFile(join(cli, 'settings.json'), '{"toolPermission":"proceed-in-sandbox"}')
    await writeFile(join(cli, 'unrelated'), 'private')
    const executable = await realpath(process.execPath)
    const profile = await macRouterProfile({ dataDir: root, sourceHome, executable, port: coord.port, proxyKey: 'fixture' })
    const ready = Promise.withResolvers<void>()
    let transport: ReturnType<typeof launchAcpProcess> | undefined
    const script = [
      "import { createInterface } from 'node:readline'",
      'for await (const line of createInterface({ input: process.stdin })) {',
      '  const { id, method } = JSON.parse(line)',
      "  const meta = { antigravity: { systemPrompt: { append: true } } }",
      "  const result = method === 'initialize' ? { protocolVersion: 1, _meta: meta } : method === 'session/new' ? { sessionId: 'fixture', modes: { currentModeId: 'default' } } : null",
      '  if (result) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + String.fromCharCode(10))',
      '}',
    ].join('\n')
    executor = new RouterAcpExecutor({
      ...profile, port: coord.port,
      async launch() {
        const options = await profile.prepare()
        transport = launchAcpProcess({ ...options, args: ['--input-type=module', '-e', script] }, true)
        ready.resolve()
        return transport
      },
    }, budget.reserveRouterResident)
    const router = executor
    const launch = { executable: f.executable, cwd: f.workspace, args: ['acp'],
      environment: { ...f.environment, FAKE_AGY_AUTH_DIR: f.root, FAKE_AGY_AUTH_STATE: 'signed_in' } }
    auth = createAgyAuth({ direct: true }, launch, true, { budget, active: () => true, wake() {}, onConfig() {},
      revokeRouter: () => router.retire(), reset: () => router.retire() })
    const roundSignal = new AbortController()
    const grant = coord.issue({ id: 'router', sessionId: 'primary', userMessageId: 'user', generation: 1, runEpoch: 'epoch' } as
      Parameters<typeof coord.issue>[0], roundSignal.signal, () => true, () => [], () => {})
    const release = budget.reserveRouter()
    expect(release).toBeTypeOf('function')
    const running = router.execute({ mode: 'coord', usage: { role: 'router', origin: 'router_coord' }, signal: roundSignal.signal, blocks: [{ type: 'text', text: 'wait' }], coordination: grant.server,
      text() {}, onDisconnected: grant.revoke })
    await ready.promise
    const home = join(root, 'router-home')
    expect((await stat(home)).mode & 0o777).toBe(0o700)
    expect(await readFile(join(agyCliDir(home), routerTokenName), 'utf8')).toBe(synthetic)
    expect(await readFile(join(agyCliDir(home), 'settings.json'), 'utf8')).toBe('{}\n')
    await expect(lstat(join(agyCliDir(home), 'unrelated'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(budget.routerResidentBytes).toBeGreaterThan(0)
    await auth.logout({ id: 'legacy', role: 'owner', kind: 'legacy' })
    expect(await running).toBe('cancelled')
    expect(await transport?.closed).toMatchObject({ signal: 'SIGKILL' })
    expect(budget.routerResidentBytes).toBe(0)
    await expect(lstat(home)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(dirname(profile.cwd)).toBe(root)
    release?.()
  } finally {
    await Promise.all([auth?.close(), executor?.close(), coord.close()])
    await f.cleanup()
  }
})

it('manages bwrap-userns-restrict local include preserving admin content, honoring overrides, and rolling back on failure', async () => {
  const f = await createIsolation()
  try {
    const commands = [
      'source deploy/setup-agy-sandbox.sh',
      'ROOT="$1"',
      'mkdir -p "$ROOT/etc/apparmor.d/local"',
      'printf "profile bwrap {}\\n" > "$ROOT/etc/apparmor.d/bwrap-userns-restrict"',
      'printf "# admin rule\\n/opt/custom/tool rix,\\n" > "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      'export MOCK_FAIL=none',
      'apparmor_parser() {',
      '  echo "parser:$*" >> "$ROOT/calls"',
      '  if [ "$1" = "--skip-kernel-load" ] && [ "$MOCK_FAIL" = "skip" ]; then return 1; fi',
      '  if [ "$1" = "--replace" ] && [ "$MOCK_FAIL" = "replace" ]; then MOCK_FAIL=none; return 1; fi',
      '}',
      'mock_bwrap() { [ "$MOCK_FAIL" != "bwrap" ]; }',
      'install_bwrap_local_apparmor deploy/hachimi-bwrap-local.apparmor "$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/hachimi-agy" mock_bwrap',
      'grep -Fq "# admin rule" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      'grep -Fq "/opt/custom/tool rix," "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      'grep -Fq "priority=10 /usr/local/bin/agy px -> &bwrap//&hachimi-agy," "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      // Override @{HACHIMI_AGY} and re-run idempotently
      'printf "@{HACHIMI_AGY} = /opt/agy/bin/agy\\n" > "$ROOT/etc/apparmor.d/local/hachimi-agy"',
      'install_bwrap_local_apparmor deploy/hachimi-bwrap-local.apparmor "$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/hachimi-agy" mock_bwrap',
      'grep -Fq "priority=10 /opt/agy/bin/agy px -> &bwrap//&hachimi-agy," "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      'test "$(grep -c "BEGIN HACHIMI MANAGED BLOCK" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict")" = 1',
      // Failure on behavioral bwrap self-check rolls back local file to prior content and reloads parser
      'cp "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/expected-rollback"',
      'printf "@{HACHIMI_AGY} = /bad/agy/path\\n" > "$ROOT/etc/apparmor.d/local/hachimi-agy"',
      'export MOCK_FAIL=bwrap',
      'if install_bwrap_local_apparmor deploy/hachimi-bwrap-local.apparmor "$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/hachimi-agy" mock_bwrap; then exit 9; fi',
      'cmp -s "$ROOT/expected-rollback" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      // Failure when no prior local file existed removes newly created file
      'rm -f "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      'export MOCK_FAIL=skip',
      'if install_bwrap_local_apparmor deploy/hachimi-bwrap-local.apparmor "$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/hachimi-agy" mock_bwrap; then exit 10; fi',
      'test ! -e "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      // Parser < 4.1 (e.g. 4.0.1) strips priority=10 from local/bwrap-userns-restrict
      'export MOCK_FAIL=none',
      'rm -f "$ROOT/etc/apparmor.d/local/hachimi-agy"',
      'apparmor_parser() { if [ "$1" = "--version" ]; then echo "AppArmor parser version 4.0.1"; return 0; fi; }',
      'install_bwrap_local_apparmor deploy/hachimi-bwrap-local.apparmor "$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/hachimi-agy" mock_bwrap',
      'grep -Fq "/usr/local/bin/agy px -> &bwrap//&hachimi-agy," "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      'if grep -Fq "priority=10" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"; then exit 11; fi',
    ].join('\n')
    const result = await runIsolatedCommand('/bin/bash', ['-c', commands, 'bwrap-local-test', f.root], { cwd: repo })
    expect(result).toMatchObject({ exitCode: 0, errors: '' })
  } finally {
    await f.cleanup()
  }
})

it('renders per-profile AppArmor policies cleanly across 3.0, 4.0, 4.1, and 5.0 parser versions', async () => {
  const f = await createIsolation()
  try {
    const commands = [
      'source deploy/setup-agy-sandbox.sh',
      'render_hachimi_apparmor deploy/hachimi-agy.apparmor 3.0 3.0 > "$1/aa30"',
      'render_hachimi_apparmor deploy/hachimi-agy.apparmor 4.0 4.0 > "$1/aa40"',
      'render_hachimi_apparmor deploy/hachimi-agy.apparmor 4.0 4.1 > "$1/aa41"',
      'render_hachimi_apparmor deploy/hachimi-agy.apparmor 5.0 5.0 > "$1/aa50"',
    ].join('\n')
    const result = await runIsolatedCommand('/bin/bash', ['-c', commands, 'aa-render-test', f.root], { cwd: repo })
    expect(result).toMatchObject({ exitCode: 0, errors: '' })

    const [aa30, aa40, aa41, aa50] = await Promise.all([
      readFile(join(f.root, 'aa30'), 'utf8'),
      readFile(join(f.root, 'aa40'), 'utf8'),
      readFile(join(f.root, 'aa41'), 'utf8'),
      readFile(join(f.root, 'aa50'), 'utf8'),
    ])

    expect(aa30).toMatch(/^abi <abi\/3\.0>,/u)
    expect(aa30).not.toContain('allow all')
    expect(aa30).not.toContain('priority=10')
    expect(aa30).not.toContain('userns')
    expect(aa30).not.toContain('remount')
    expect(aa30).not.toContain('io_uring')
    expect(aa30).toContain('signal (send, receive) peer=hachimi-router-agy//&hachimi-router-supervisor,')
    const aa30Executor = extractProfileBlock(aa30, 'hachimi-executor')
    expect(aa30Executor).toContain('/usr/bin/bwrap ix,')
    expect(aa30Executor).toContain('@{HACHIMI_AGY} px -> hachimi-executor//&hachimi-agy,')
    const aa30Agy = extractProfileBlock(aa30, 'hachimi-agy')
    expect(aa30Agy).not.toContain('/** ix,')
    expect(aa30Agy).toContain('@{HACHIMI_AGY} ix,')
    expect(aa30Agy).toContain('/** px -> hachimi-agy//&hachimi-agy-tool,')
    const aa30Tool = extractProfileBlock(aa30, 'hachimi-agy-tool')
    expect(aa30Tool).toContain('capability,')
    expect(aa30Tool).toContain('/** ix,')
    expect(aa30Tool).not.toContain('deny capability,')
    expect(extractProfileBlock(aa30, 'hachimi-router-supervisor')).toContain('deny capability,')

    expect(aa40).toMatch(/^abi <abi\/4\.0>,/u)
    expect(aa40).not.toContain('allow all')
    expect(aa40).not.toContain('priority=10')
    const aa40Executor = extractProfileBlock(aa40, 'hachimi-executor')
    expect(aa40Executor).toContain('allow userns,')
    expect(aa40Executor).toContain('/usr/bin/bwrap ix,')
    expect(aa40Executor).toContain('@{HACHIMI_AGY} px -> hachimi-executor//&hachimi-agy,')
    const aa40Agy = extractProfileBlock(aa40, 'hachimi-agy')
    expect(aa40Agy).not.toContain('/** ix,')
    expect(aa40Agy).toContain('@{HACHIMI_AGY} ix,')
    expect(aa40Agy).toContain('/** px -> hachimi-agy//&hachimi-agy-tool,')
    const aa40Tool = extractProfileBlock(aa40, 'hachimi-agy-tool')
    expect(aa40Tool).toContain('allow capability,')
    expect(aa40Tool).toContain('allow userns,')
    expect(aa40Tool).not.toContain('deny capability,')
    expect(aa40Tool).not.toContain('deny userns,')
    expect(extractProfileBlock(aa40, 'hachimi-router-supervisor')).toContain('deny capability,')

    for (const [policy, expectedAbi] of [[aa41, /^abi <abi\/4\.0>,/u], [aa50, /^abi <abi\/5\.0>,/u]] as const) {
      expect(policy).toMatch(expectedAbi)
      const execBlock = extractProfileBlock(policy, 'hachimi-executor')
      expect(execBlock).toContain('allow all,')
      expect(execBlock).toContain('priority=10 /usr/bin/bwrap ix,')
      expect(execBlock).toContain('priority=10 @{HACHIMI_AGY} px -> hachimi-executor//&hachimi-agy,')
      const toolBlock = extractProfileBlock(policy, 'hachimi-agy-tool')
      expect(toolBlock).toContain('allow all,')
      expect(toolBlock).toContain('userns,')
      expect(toolBlock).not.toContain('deny capability,')
      expect(toolBlock).not.toContain('deny userns,')
      expect(extractProfileBlock(policy, 'hachimi-router-supervisor')).toContain('deny capability,')
    }
  } finally {
    await f.cleanup()
  }
})

function extractProfileBlock(policy: string, profileName: string): string {
  const match = new RegExp(`^profile\\s+${profileName}\\b[^{]*\\{([\\s\\S]*?)^\\}`, 'mu').exec(policy)
  if (!match?.[1]) throw new Error(`Profile not found: ${profileName}`)
  return match[1]
}

it('retains tight blanket /proc/sys and /sys write denies in hachimi-executor, hachimi-agy, and hachimi-router-supervisor across all parser variants', async () => {
  const f = await createIsolation()
  try {
    const commands = [
      'source deploy/setup-agy-sandbox.sh',
      'render_hachimi_apparmor deploy/hachimi-agy.apparmor 3.0 3.0 > "$1/aa30"',
      'render_hachimi_apparmor deploy/hachimi-agy.apparmor 4.0 4.0 > "$1/aa40"',
      'render_hachimi_apparmor deploy/hachimi-agy.apparmor 4.0 4.1 > "$1/aa41"',
      'render_hachimi_apparmor deploy/hachimi-agy.apparmor 5.0 5.0 > "$1/aa50"',
    ].join('\n')
    const result = await runIsolatedCommand('/bin/bash', ['-c', commands, 'aa-blanket-deny-test', f.root], { cwd: repo })
    expect(result).toMatchObject({ exitCode: 0, errors: '' })

    const variants = await Promise.all(['aa30', 'aa40', 'aa41', 'aa50'].map((name) => readFile(join(f.root, name), 'utf8')))
    for (const policy of variants) {
      for (const profileName of ['hachimi-executor', 'hachimi-agy', 'hachimi-router-supervisor']) {
        const body = extractProfileBlock(policy, profileName)
        expect(body).toContain('deny /proc/{acpi,bus,fs,irq,mtrr,scsi,sys}{,/**} w,')
        expect(body).toContain('deny /sys{,/**} w,')
        expect(body).not.toContain('max_user_namespaces')
      }
    }
  } finally {
    await f.cleanup()
  }
})

it('probes AppArmor executor bwrap without --disable-userns and keeps --disable-userns strictly on the Router inner Hook probe', async () => {
  const f = await createIsolation()
  try {
    const commands = [
      'source deploy/setup-agy-sandbox.sh',
      'ROOT="$1"',
      'mkdir -p "$ROOT/bin"',
      'cat > "$ROOT/bin/bwrap" <<\'EOF\'',
      '#!/bin/sh',
      'if [ "${1:-}" = "--help" ]; then',
      '  if [ "${MOCK_BWRAP_HELP_FAIL:-0}" = "1" ]; then exit 1; fi',
      '  if [ "${MOCK_BWRAP_DISABLE_USERNS:-1}" = "1" ]; then',
      '    printf "usage: bwrap --disable-userns\\n"',
      '  else',
      '    printf "usage: bwrap --unshare-user\\n"',
      '  fi',
      '  exit 0',
      'fi',
      'printf "%s\\n" "$*" > "$MOCK_LOG_DIR/bwrap-args"',
      'if [ "${MOCK_BWRAP_RUN_FAIL:-0}" = "1" ]; then exit 1; fi',
      'exit 0',
      'EOF',
      'chmod 0755 "$ROOT/bin/bwrap"',
      'cat > "$ROOT/bin/systemd-run" <<\'EOF\'',
      '#!/bin/sh',
      'printf "%s\\n" "$@" > "$MOCK_LOG_DIR/systemd-run-args"',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--" ]; then shift; break; fi',
      '  shift',
      'done',
      'exec "$@"',
      'EOF',
      'chmod 0755 "$ROOT/bin/systemd-run"',
      'export MOCK_LOG_DIR="$ROOT/logs"',
      'mkdir -p "$MOCK_LOG_DIR"',
      'export MOCK_BWRAP_UID=0',
      'stat() { if [ "$1" = "-c" ] && [ "$2" = "%u" ]; then printf "%s\\n" "$MOCK_BWRAP_UID"; return 0; fi; command stat "$@"; }',
      'runuser() {',
      '  user=$2',
      '  shift 3',
      '  printf "%s\\n" "$*" > "$MOCK_LOG_DIR/runuser-$user-args"',
      '  "$@"',
      '}',
      // 1. AppArmor Worker probe omits --disable-userns and forwards systemd hardening
      'printf "hachimi-executor (enforce)\\n" > "$ROOT/attr-current"',
      'probe_apparmor_executor_bwrap "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current"',
      'if grep -Fq -- "--disable-userns" "$MOCK_LOG_DIR/bwrap-args"; then exit 8; fi',
      'grep -Fxq -- "AppArmorProfile=hachimi-executor" "$MOCK_LOG_DIR/systemd-run-args"',
      'grep -Fxq -- "NoNewPrivileges=true" "$MOCK_LOG_DIR/systemd-run-args"',
      'grep -Fxq -- "CapabilityBoundingSet=" "$MOCK_LOG_DIR/systemd-run-args"',
      'grep -Fxq -- "ReadOnlyPaths=/sys" "$MOCK_LOG_DIR/systemd-run-args"',
      'grep -Fxq -- "User=hachimi-agent" "$MOCK_LOG_DIR/systemd-run-args"',
      'grep -Fxq -- "Group=hachimi-agent" "$MOCK_LOG_DIR/systemd-run-args"',
      // Regression guard: systemd-run expands ${...} in ExecStart arguments before /bin/sh runs
      'if grep -Fq -- \'${\' "$MOCK_LOG_DIR/systemd-run-args"; then exit 9; fi',
      // 2. Success with stacked enforced labels (both orderings)
      'printf "hachimi-executor//&unconfined (enforce)\\n" > "$ROOT/attr-current"',
      'probe_apparmor_executor_bwrap "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current"',
      'printf "unconfined//&hachimi-executor (enforce)" > "$ROOT/attr-current"',
      'probe_apparmor_executor_bwrap "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current"',
      'if grep -Fq -- "--disable-userns" "$MOCK_LOG_DIR/bwrap-args"; then exit 10; fi',
      // 3. Fail-closed: missing bwrap
      'if probe_apparmor_executor_bwrap "$ROOT/bin/missing-bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current" 2>/dev/null; then exit 11; fi',
      // 4. Fail-closed: symlink bwrap
      'ln -s "$ROOT/bin/bwrap" "$ROOT/bin/bwrap-link"',
      'if probe_apparmor_executor_bwrap "$ROOT/bin/bwrap-link" "$ROOT/bin/systemd-run" "$ROOT/attr-current" 2>/dev/null; then exit 12; fi',
      // 5. Fail-closed: non-root bwrap
      'if MOCK_BWRAP_UID=1000 probe_apparmor_executor_bwrap "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current" 2>/dev/null; then exit 13; fi',
      // 6. Fail-closed: missing systemd-run
      'if probe_apparmor_executor_bwrap "$ROOT/bin/bwrap" "$ROOT/bin/missing-systemd-run" "$ROOT/attr-current" 2>/dev/null; then exit 15; fi',
      // 7. Fail-closed: unconfined label
      'printf "unconfined\\n" > "$ROOT/attr-current"',
      'if probe_apparmor_executor_bwrap "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current" 2>/dev/null; then exit 16; fi',
      // 8. Fail-closed: complain label
      'printf "hachimi-executor (complain)\\n" > "$ROOT/attr-current"',
      'if probe_apparmor_executor_bwrap "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current" 2>/dev/null; then exit 17; fi',
      // 9. Fail-closed: complain hachimi-executor stacked with enforced other profile
      'printf "hachimi-executor (complain)//&other (enforce)\\n" > "$ROOT/attr-current"',
      'if probe_apparmor_executor_bwrap "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current" 2>/dev/null; then exit 18; fi',
      // 10. Fail-closed: bwrap execution fails inside confined probe
      'printf "hachimi-executor (enforce)\\n" > "$ROOT/attr-current"',
      'if MOCK_BWRAP_RUN_FAIL=1 probe_apparmor_executor_bwrap "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current" 2>/dev/null; then exit 19; fi',
      // 11. bwrap-systemd probe: Worker leg omits --disable-userns; Router inner Hook leg keeps --disable-userns when supported
      'probe_bwrap_sandbox "$ROOT/bin/bwrap"',
      'if grep -Fq -- "--disable-userns" "$MOCK_LOG_DIR/runuser-hachimi-agent-args"; then exit 20; fi',
      'grep -Fq -- "--unshare-net" "$MOCK_LOG_DIR/runuser-hachimi-router-args"',
      'grep -Fq -- "--disable-userns" "$MOCK_LOG_DIR/runuser-hachimi-router-args"',
      // 12. bwrap-systemd probe omits --disable-userns on Router inner Hook leg when bwrap lacks --disable-userns
      'MOCK_BWRAP_DISABLE_USERNS=0 probe_bwrap_sandbox "$ROOT/bin/bwrap"',
      'if grep -Fq -- "--disable-userns" "$MOCK_LOG_DIR/runuser-hachimi-router-args"; then exit 21; fi',
      // 13. Fail-closed: bwrap --help error on capability detection and probe_bwrap_sandbox
      'if MOCK_BWRAP_HELP_FAIL=1 detect_bwrap_disable_userns_flag "$ROOT/bin/bwrap" >/dev/null 2>&1; then exit 22; fi',
      'if MOCK_BWRAP_HELP_FAIL=1 probe_bwrap_sandbox "$ROOT/bin/bwrap" 2>/dev/null; then exit 23; fi',
    ].join('\n')
    const result = await runIsolatedCommand('/bin/bash', ['-c', commands, 'aa-probe-test', f.root], { cwd: repo })
    expect(result).toMatchObject({ exitCode: 0, errors: '' })
  } finally {
    await f.cleanup()
  }
})

it('rolls back AppArmor policy and local bwrap include cleanly on both upgrade and fresh-install probe failures', async () => {
  const f = await createIsolation()
  try {
    const commands = [
      'source deploy/setup-agy-sandbox.sh',
      'ROOT="$1"',
      'mkdir -p "$ROOT/bin" "$ROOT/etc/apparmor.d/local"',
      'printf "profile bwrap {}\\n" > "$ROOT/etc/apparmor.d/bwrap-userns-restrict"',
      'printf "hachimi-executor (enforce)\\n" > "$ROOT/attr-current"',
      'cat > "$ROOT/bin/bwrap" <<\'EOF\'',
      '#!/bin/sh',
      'if [ "${1:-}" = "--help" ]; then printf "usage: bwrap --disable-userns\\n"; exit 0; fi',
      'if [ "${1:-}" = "--unshare-user" ] && [ "${2:-}" = "--ro-bind" ]; then exit 0; fi',
      'if [ "${MOCK_PROBE_FAIL:-0}" = "1" ]; then exit 1; fi',
      'exit 0',
      'EOF',
      'chmod 0755 "$ROOT/bin/bwrap"',
      'cat > "$ROOT/bin/systemd-run" <<\'EOF\'',
      '#!/bin/sh',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--" ]; then shift; break; fi',
      '  shift',
      'done',
      'exec "$@"',
      'EOF',
      'chmod 0755 "$ROOT/bin/systemd-run"',
      'stat() { if [ "$1" = "-c" ] && [ "$2" = "%u" ]; then printf "0\\n"; return 0; fi; command stat "$@"; }',
      'apparmor_parser() {',
      '  if [ "$1" = "--version" ]; then echo "AppArmor parser version 5.0.0"; return 0; fi',
      '  if [ "$1" = "--remove" ]; then',
      '    if [ ! -f "$2" ]; then echo "MISSING_FOR_REMOVE:$2" >> "$ROOT/calls"; return 9; fi',
      '    echo "remove-exists:$2" >> "$ROOT/calls"',
      '    if [ "${MOCK_REMOVE_FAIL:-0}" = "1" ]; then return 1; fi',
      '    return 0',
      '  fi',
      '  echo "parser:$1:$2" >> "$ROOT/calls"',
      '  return 0',
      '}',
      // Case 1: Upgrade rollback restores prior hachimi-agy and local/bwrap-userns-restrict and reloads both
      'printf "# previous hachimi policy\\n" > "$ROOT/etc/apparmor.d/hachimi-agy"',
      'printf "# previous local bwrap\\n" > "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      ': > "$ROOT/calls"',
      'if MOCK_PROBE_FAIL=1 apply_apparmor_policies deploy/hachimi-agy.apparmor deploy/hachimi-bwrap-local.apparmor "$ROOT/etc/apparmor.d/hachimi-agy" "$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/hachimi-agy" "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current"; then exit 21; fi',
      'test "$(cat "$ROOT/etc/apparmor.d/hachimi-agy")" = "# previous hachimi policy"',
      'test "$(cat "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict")" = "# previous local bwrap"',
      'test "$(grep -c "parser:--replace:$ROOT/etc/apparmor.d/hachimi-agy" "$ROOT/calls")" = 2',
      'test "$(grep -c "parser:--replace:$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/calls")" = 2',
      'if grep -Fq "remove-exists:" "$ROOT/calls"; then exit 22; fi',
      'test "$(find "$ROOT/etc/apparmor.d" -name "*.bak*" -o -name "*.stage*" | wc -l | tr -d " ")" = 0',
      // Case 2: Fresh-install rollback calls apparmor_parser --remove BEFORE deleting candidate hachimi-agy and removes newly created local/bwrap-userns-restrict
      'rm -f "$ROOT/etc/apparmor.d/hachimi-agy" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      ': > "$ROOT/calls"',
      'if MOCK_PROBE_FAIL=1 apply_apparmor_policies deploy/hachimi-agy.apparmor deploy/hachimi-bwrap-local.apparmor "$ROOT/etc/apparmor.d/hachimi-agy" "$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/hachimi-agy" "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current"; then exit 23; fi',
      'test ! -e "$ROOT/etc/apparmor.d/hachimi-agy"',
      'test ! -e "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      'grep -Fxq "remove-exists:$ROOT/etc/apparmor.d/hachimi-agy" "$ROOT/calls"',
      'if grep -Fq "MISSING_FOR_REMOVE" "$ROOT/calls"; then exit 24; fi',
      'test "$(grep -c "parser:--replace:$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/calls")" = 2',
      'test "$(find "$ROOT/etc/apparmor.d" -name "*.bak*" -o -name "*.stage*" | wc -l | tr -d " ")" = 0',
      // Case 3: Rollback failure surfaces error to stderr while still cleaning up candidate file
      ': > "$ROOT/calls"',
      'if MOCK_PROBE_FAIL=1 MOCK_REMOVE_FAIL=1 apply_apparmor_policies deploy/hachimi-agy.apparmor deploy/hachimi-bwrap-local.apparmor "$ROOT/etc/apparmor.d/hachimi-agy" "$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/hachimi-agy" "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current" 2>"$ROOT/rollback-err"; then exit 25; fi',
      'grep -Fq "AppArmor rollback error: failed to remove loaded policy" "$ROOT/rollback-err"',
      'test ! -e "$ROOT/etc/apparmor.d/hachimi-agy"',
      // Case 4: Happy path installs both files and leaves zero backup artifacts
      ': > "$ROOT/calls"',
      'apply_apparmor_policies deploy/hachimi-agy.apparmor deploy/hachimi-bwrap-local.apparmor "$ROOT/etc/apparmor.d/hachimi-agy" "$ROOT/etc/apparmor.d/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict" "$ROOT/etc/apparmor.d/local/hachimi-agy" "$ROOT/bin/bwrap" "$ROOT/bin/systemd-run" "$ROOT/attr-current"',
      'test -f "$ROOT/etc/apparmor.d/hachimi-agy"',
      'test -f "$ROOT/etc/apparmor.d/local/bwrap-userns-restrict"',
      'grep -Fq "deny /proc/{acpi,bus,fs,irq,mtrr,scsi,sys}{,/**} w," "$ROOT/etc/apparmor.d/hachimi-agy"',
      'test "$(find "$ROOT/etc/apparmor.d" -name "*.bak*" -o -name "*.stage*" | wc -l | tr -d " ")" = 0',
    ].join('\n')
    const result = await runIsolatedCommand('/bin/bash', ['-c', commands, 'aa-rollback-test', f.root], { cwd: repo })
    expect(result).toMatchObject({ exitCode: 0, errors: '' })
  } finally {
    await f.cleanup()
  }
})

it('prepareRouterCwd normalizes router-empty to 0555 under umasks 0000, 0022, 0027, and 0077', async () => {
  const f = await createIsolation()
  const moduleUrl = new URL('../../../apps/server/src/acp/router-profile.ts', import.meta.url).href
  try {
    const root = await realpath(f.root)
    for (const mask of [0o000, 0o022, 0o027, 0o077]) {
      const sub = join(root, `mask-${mask.toString(8)}`)
      await mkdir(sub, { mode: 0o755 })
      const res = await runIsolatedCommand(process.execPath, [
        '--input-type=module', '-e',
        `process.umask(${mask}); const { prepareRouterCwd } = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(await prepareRouterCwd(${JSON.stringify(sub)}))`,
      ], { cwd: repo })
      expect(res).toMatchObject({ exitCode: 0, errors: '' })
      expect(res.output.trim()).toBe(join(sub, 'router-empty'))
      expect((await stat(res.output.trim())).mode & 0o7777).toBe(0o555)
    }
  } finally {
    await f.cleanup()
  }
})
