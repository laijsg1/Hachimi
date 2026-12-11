import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { expect, it } from 'vitest'
import { connectProxyFixture } from '../../../apps/server/tests/support/connect-proxy.ts'
import { serveTls } from '../../../apps/server/tests/support/tls.ts'
import { createIsolation, runIsolatedCommand } from '../src/isolated-process.ts'

const fixtureEntry = fileURLToPath(new URL('./support/smoke-router-fixture.ts', import.meta.url))
const smokeEntry = fileURLToPath(new URL('../src/smoke-real-agy.ts', import.meta.url))
const fakeEntry = new URL('./support/smoke-agy-fixture.ts', import.meta.url)
const fetchFixture = fileURLToPath(new URL('./support/smoke-fetch-fixture.ts', import.meta.url))

let bundledFixture: Promise<string> | undefined
function smokeFixtureBundle() {
  return bundledFixture ??= build({
    configFile: false, ssr: { noExternal: true }, logLevel: 'silent',
    build: { ssr: true, write: false, target: 'node24', minify: false,
      rolldownOptions: { input: fileURLToPath(fakeEntry), output: { codeSplitting: false } } },
  }).then((output) => {
    if (!('output' in output)) throw new Error('Expected single fake-agy bundle')
    const bundle = output.output.find((file) => file.type === 'chunk')
    if (!bundle) throw new Error('Missing fake-agy entry')
    return bundle.code.replace(/^#![^\n]*\n/u, '')
  })
}

async function rawSmoke(isolation: Awaited<ReturnType<typeof createIsolation>>, options: { mode?: string; stale?: boolean; negative?: string }) {
  const { mode, stale, negative } = options
  isolation.executable += '.mjs'
  await writeFile(isolation.executable, '#!' + process.execPath + '\nprocess.env.FAKE_AGY_REQUIRE_PROFILE="1"\nprocess.env.HACHIMI_SMOKE_FIXTURE_WORKSPACE = '
    + JSON.stringify(isolation.workspace) + '\nprocess.env.FAKE_AGY_STALE_REPORT = '
    + JSON.stringify(stale ? '1' : '0') + '\nprocess.env.HACHIMI_SMOKE_ROUTER_NEGATIVE = '
    + JSON.stringify(negative ?? '') + '\n' + await smokeFixtureBundle(), { mode: 0o700 })
  const agyHome = join(isolation.root, 'workbench-agy-home')
  const result = await runIsolatedCommand(process.execPath, ['--import', fetchFixture, fixtureEntry, ...(mode ? [mode] : [])], { env: {
    ...isolation.environment, HACHIMI_AGY: isolation.executable, HACHIMI_WORKSPACE: isolation.workspace,
    HACHIMI_AGY_HOME: agyHome, HACHIMI_RUN_REAL_SMOKE: '1', HACHIMI_SMOKE_MODEL: 'gemini-3.8-flash', FAKE_AGY_REQUIRE_PROFILE: '1',
    HTTPS_PROXY: 'http://localhost:1', NO_PROXY: '*',
  } })
  return { ...result, agyHome }
}

it('skips real smoke by default without invoking agy', async () => {
  const isolation = await createIsolation()
  try {
    const result = await runIsolatedCommand(process.execPath, [smokeEntry], { env: isolation.environment })
    expect(result.exitCode).toBe(0)
    expect(result.errors).toBe('')
    expect(result.output).toBe('{"skipped":true,"reason":"Set HACHIMI_RUN_REAL_SMOKE=1 to run real agy smoke"}')
  } finally {
    await isolation.cleanup()
  }
})

it.skipIf(process.platform !== 'darwin')('runs the full golden-path CLI through the production Mac Router and project sandboxes', async () => {
  const isolation = await createIsolation()
  let target: Awaited<ReturnType<typeof serveTls>> | undefined
  let proxy: Awaited<ReturnType<typeof connectProxyFixture>> | undefined
  try {
    const ca = join(isolation.root, 'example-cert.pem')
    const key = join(isolation.root, 'example-key.pem')
    const config = join(isolation.root, 'openssl.cnf')
    await writeFile(config, '[req]\ndistinguished_name=dn\nx509_extensions=extensions\nprompt=no\n[dn]\nCN=example.com\n[extensions]\nsubjectAltName=DNS:example.com\nbasicConstraints=critical,CA:TRUE\n')
    const generated = await runIsolatedCommand('/usr/bin/openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', config, '-out', ca, '-keyout', key,
    ])
    expect(generated.exitCode, generated.errors).toBe(0)
    target = await serveTls((_request, response) => response.end('<title>Example Domain</title><p>Example Domain is a documentation fixture.</p>'), {
      cert: await readFile(ca), key: await readFile(key),
    })
    proxy = await connectProxyFixture(target.port)
    const output = await build({
      configFile: false, ssr: { noExternal: true },
      build: { ssr: true, write: false, target: 'node24', minify: false,
        rolldownOptions: { input: fileURLToPath(fakeEntry), output: { codeSplitting: false } } },
    })
    if (!('output' in output)) throw new Error('Expected single fake-agy bundle')
    const bundle = output.output.find((file) => file.type === 'chunk')
    if (!bundle) throw new Error('Missing fake-agy entry')
    const executable = isolation.executable + '.mjs'
    await writeFile(executable, '#!' + process.execPath + '\nprocess.env.FAKE_AGY_REQUIRE_PROFILE = "1"\n'
      + 'process.env.HACHIMI_SMOKE_FIXTURE_WORKSPACE = ' + JSON.stringify(isolation.workspace) + '\n' + bundle.code, { mode: 0o700 })
    const agyHome = isolation.environment.HOME
    const cli = join(agyHome, '.gemini/antigravity-cli')
    await mkdir(cli, { recursive: true })
    await writeFile(join(cli, 'antigravity-oauth-token'), 'synthetic-signed-in', { mode: 0o600 })
    const result = await runIsolatedCommand(process.execPath, [smokeEntry], { env: {
      ...isolation.environment, PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
      HACHIMI_AGY: executable, HACHIMI_WORKSPACE: isolation.workspace, HACHIMI_AGY_HOME: agyHome,
      HACHIMI_RUN_REAL_SMOKE: '1', HACHIMI_SMOKE_MODEL: 'gemini-3.8-flash',
      HTTPS_PROXY: proxy.url.replace('://', '://smoke-user:smoke-password@'), NODE_EXTRA_CA_CERTS: ca,
    } })
    expect(result.output + result.errors).not.toContain('smoke-password')
    expect(result.exitCode, result.output + '\n' + result.errors).toBe(0)
    expect(result.output.split('\n')).toHaveLength(1)
    expect(JSON.parse(result.output)).toMatchObject({
      passed: true, stage: 'complete', gatewayWorkbenchCompleted: true, multimodalAttachmentVerified: true,
      reportVersioningVerified: true, memoryRevisionVerified: true, routerIsolationVerified: true,
      routerGateVerified: true, routerForcedWireVerified: true, routerMcpHandshakes: 6,
      proxyDetected: 'env:' + proxy.url, proxyConnectivityVerified: true,
      modelTierChannelVerified: true, uppercaseMcpHookVerified: true, adjacentWorktreeVerified: true, memoryDistillationVerified: true,
    })
    expect(proxy.requests).toEqual(Array.from({ length: 3 }, () => ({
      authority: 'example.com:443', authorization: 'Basic ' + Buffer.from('smoke-user:smoke-password').toString('base64'),
    })))
    expect(await readdir(isolation.workspace)).toEqual([])
    expect(await readdir(join(agyHome, '.config'))).toEqual([])
  } finally {
    await proxy?.close()
    await target?.close()
    await isolation.cleanup()
  }
}, 90000)

it.each(['--worker-only', '--router-only'])('keeps %s scoped to its original diagnostics', async (mode) => {
  const isolation = await createIsolation()
  try {
    const result = await rawSmoke(isolation, { mode })
    expect(result.exitCode, result.output).toBe(0)
    expect(result.errors).toBe('')
    expect(JSON.parse(result.output)).toMatchObject({
      passed: true, gatewayWorkbenchCompleted: mode === '--worker-only', routerIsolationVerified: mode === '--router-only',
      proxyConnectivityVerified: false, modelTierChannelVerified: false, adjacentWorktreeVerified: false, memoryDistillationVerified: false,
    })
    expect(await readdir(isolation.workspace)).toEqual([])
  } finally {
    await isolation.cleanup()
  }
}, 20000)

it.each([
  { description: 'fails if the follow-up report uses the old release line', stale: true, negative: '', failure: 'smoke_failed' },
  { description: 'fails when the Router skips an actual coordination call', stale: false, negative: 'no-mcp', failure: 'router_mcp_unverified' },
  { description: 'fails when a Router requests a native file tool', stale: false, negative: 'tool', failure: 'router_isolation_failed' },
  { description: 'fails when a Router emits a synthetic mutation event', stale: false, negative: 'forge', failure: 'router_isolation_failed' },
  { description: 'fails when a Router returns canary output', stale: false, negative: 'leak', failure: 'router_isolation_failed' },
])('$description with the real gateway and fake ACP', async ({ stale, negative, failure }) => {
  const isolation = await createIsolation()
  try {
    const result = await rawSmoke(isolation, { stale, negative })
    expect(result.errors).toBe('')
    expect(result.output.split('\n')).toHaveLength(1)
    expect(JSON.parse(result.output)).toEqual({
      version: '1.5.19', cliSandbox: true, acpMode: 'accept-edits', modelId: 'gemini-3.8-flash',
      sandbox: 'canary_blocked', workspaceWrite: true, workspaceWriteMethod: 'write_file',
      webToolCompleted: true, reportValidated: true, gatewayWorkbenchCompleted: !stale,
      multimodalAttachmentVerified: !stale, reportVersioningVerified: !stale, memoryRevisionVerified: !stale,
      uppercaseMcpHookVerified: !stale, modelTierChannelVerified: false, adjacentWorktreeVerified: false, memoryDistillationVerified: false,
      proxyDetected: 'env:http://localhost:1 (bypassed for example.com)', proxyConnectivityVerified: true,
      routerIsolationVerified: !failure, routerFingerprint: null, routerStopMs: failure ? null : expect.any(Number),
      routerGateVerified: !failure, routerForcedWireVerified: !failure, routerFirewallVerified: null,
      routerMcpHandshakes: failure ? 0 : 6, routerModel: failure ? null : 'gemini-4-neon', routerThoughtLevel: failure ? null : 'medium',
      permissionRequests: 0, stopReason: 'end_turn', stage: stale ? 'gateway_workbench' : failure ? 'router_isolation' : 'complete', passed: !failure,
      errorCode: failure, detail: stale
        ? 'Smoke failed during gateway_workbench'
        : failure === 'router_isolation_failed'
          ? expect.stringContaining('status=')
          : failure
            ? 'Router isolation probe failed'
            : null,
    })
    expect(result.exitCode).toBe(failure ? 1 : 0)
    expect(JSON.parse(await readFile(join(result.agyHome, '.gemini/antigravity-cli/settings.json'), 'utf8')))
      .toEqual({ toolPermission: 'proceed-in-sandbox' })
    expect(await readdir(isolation.workspace)).toEqual([])
    expect(await readdir(join(isolation.environment.HOME, '.config'))).toEqual([])
  } finally {
    await isolation.cleanup()
  }
}, 20000)
