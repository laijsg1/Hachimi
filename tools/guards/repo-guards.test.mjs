import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { cruise } from 'dependency-cruiser'
import { describe, expect, it } from 'vitest'
import config from '../../.dependency-cruiser.cjs'
import { runIsolatedCommand } from '../hachimi-ctl/src/isolated-process.ts'
import { checkRepoGuards, inspectSource } from './check-repo-guards.mjs'
import { inspectPrivacy } from './privacy-guard.mjs'

const source = 'export const value = 1\n'
const redLine = '/' + '* eslint-disable-next-line @typescript-eslint/no-explicit-any -- bypass *' + '/\n'
const long = '\n'.repeat(1001)
const exemption = '/' + '* eslint-disable-next-line hachimi/no-product-effect -- needs third-party focus sync *' + '/\n'

async function fixture(files, test) {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-guards-'))
  try {
    for (const [name, content] of Object.entries(files)) {
      const path = join(root, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content)
    }
    return await test(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe('repository guard', () => {
  it('counts physical lines and scans red-line directives independently', () => {
    expect(inspectSource('\r\n'.repeat(1000), 'apps/server/src/exact.ts')).toEqual([])
    expect(inspectSource(long, 'apps/server/src/large.ts')).toEqual([expect.stringContaining('1001 行')])
    expect(inspectSource(redLine + source, 'tools/example.ts')).toEqual([expect.stringContaining('禁止禁用红线')])
    const disableAll = '/' + '* eslint-disable -- bypass *' + '/\n'
    expect(inspectSource(disableAll + source, 'tools/example.ts')).toEqual([expect.stringContaining('覆盖全部规则')])
    expect(inspectSource('const example = ' + JSON.stringify(redLine), 'tools/example.ts')).toEqual([])
  })

  it('excludes vendored files, generated code and fixtures from the size limit', async () => {
    await fixture({
      'apps/web/ios/App/App/public/assets/distribution.js': long + redLine,
      'apps/web/ios/App/CapApp-SPM/Package.swift': long + redLine,
      'apps/desktop/src-tauri/target/generated.ts': long + redLine,
      'apps/web/src/framework/vendor/upstream.ts': long + redLine,
      'apps/server/src/output.generated.ts': long + redLine,
      'tools/hachimi-ctl/fixtures/example.ts': long,
      'references/example.js': long + redLine,
      'nested-checkout/.git': 'gitdir: ../.git/worktrees/nested-checkout',
      'nested-checkout/apps/server/src/foreign.ts': long + redLine,
      'apps/server/src/oversize.ts': long,
    }, async (root) => {
      const { violations } = await checkRepoGuards(root)
      expect(violations).toEqual([expect.stringContaining('apps/server/src/oversize.ts')])
    })
  })

  it('counts reasoned exemptions across files and ignores invalid instructions and string literals', async () => {
    const multiple = '/' + '* eslint-disable-next-line hachimi/no-product-effect, hachimi/no-web-platform -- fixture uses both APIs *' + '/\n'
    const noReason = '/' + '* eslint-disable-next-line hachimi/no-fixed-wait *' + '/\n'
    await fixture({
      'apps/web/src/product/first.ts': exemption + source + multiple + source,
      'apps/web/src/product/second.ts': exemption + source + noReason + source + 'const example = ' + JSON.stringify(exemption),
      'references/ignored.ts': exemption + source,
    }, async (root) => {
      expect(await checkRepoGuards(root)).toEqual({
        violations: [], files: 2, exemptions: { 'hachimi/no-product-effect': 3, 'hachimi/no-web-platform': 1 },
      })
    })
  })

  it('keeps the review threshold nonblocking when the CLI is invoked through a symlink', async () => {
    await fixture({ 'probe.ts': (exemption + source).repeat(3) }, async (root) => {
      const directory = join(root, 'tools', 'guards')
      await mkdir(directory, { recursive: true })
      for (const file of ['check-repo-guards.mjs', 'policy.mjs', 'privacy-guard.mjs']) {
        await copyFile(new URL(file, import.meta.url), join(directory, file))
      }
      await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'dir')
      const entry = join(root, 'repo-guards.mjs')
      await symlink(join(directory, 'check-repo-guards.mjs'), entry)
      expect(await runIsolatedCommand(process.execPath, [entry])).toMatchObject({
        exitCode: 0, errors: '', output: [
          'Repo guards: 0 errors, 0 warnings (4 source files, 3 exemptions)',
          'Rule review suggested: hachimi/no-product-effect has 3 exemptions',
        ].join('\n'),
      })
    })
  })

  it('enforces line limits on native code while allowing concise comments', () => {
    expect(inspectSource(long, 'apps/desktop/src-tauri/src/large.rs')).toHaveLength(1)
    expect(inspectSource('// concise explanation\nlet url = "https://example.com/"', 'apps/desktop/src-tauri/src/main.rs')).toEqual([])
    expect(inspectSource('// concise explanation\nfinal class SceneDelegate {}', 'apps/web/ios/App/App/SceneDelegate.swift')).toEqual([])
    expect(inspectSource('#!/usr/bin/env bash\n# concise explanation\nhome="$HOME"; count=$#', 'deploy/setup.sh')).toEqual([])
    expect(inspectSource('<!-- concise explanation -->\n<div></div>', 'apps/web/index.html')).toEqual([])
    expect(inspectSource('/* concise explanation */\ndiv { color: inherit; }', 'apps/web/src/styles.css')).toEqual([])
  })

  it('blocks personal paths, credentials, hardcoded team IDs and public host IPs while allowing placeholders', async () => {
    const fakePem = '-----BEGIN ' + 'PRIVATE KEY-----\nabc\n'
    const fakePat = 'ghp_' + 'a'.repeat(24)
    const fakeTeam = 'DEVELOPMENT_TEAM = AB12CD34EF;'
    const macUserPath = '/' + 'Users/' + 'realperson/secret/repo'
    const linuxUserPath = 'file:///' + 'home/' + 'devbox/work'
    const winUserPath = 'C:\\' + 'Users\\' + 'realname\\repo'
    const publicIp = ['198', '51', '101', '9'].join('.')
    expect(inspectPrivacy('See ' + macUserPath, 'docs/NOTE.md')).toEqual([expect.stringContaining('本机绝对路径')])
    expect(inspectPrivacy(linuxUserPath, 'docs/NOTE.md')).toEqual([expect.stringContaining('本机绝对路径')])
    expect(inspectPrivacy(winUserPath, 'docs/NOTE.md')).toEqual([expect.stringContaining('本机绝对路径')])
    expect(inspectPrivacy('See /Users/example/repo and /Users/fixture/Keys/My.pem', 'docs/NOTE.md')).toEqual([])
    expect(inspectPrivacy(fakePem, 'apps/server/src/key.ts')).toEqual([expect.stringContaining('私钥 PEM')])
    expect(inspectPrivacy(fakePem, 'apps/server/tests/fixtures/outbound-tls-key.pem')).toEqual([])
    expect(inspectPrivacy('token=' + fakePat, 'docs/NOTE.md')).toEqual([expect.stringContaining('疑似真实平台密钥')])
    expect(inspectPrivacy(fakeTeam, 'apps/web/ios/App/App.xcodeproj/project.pbxproj')).toEqual([expect.stringContaining('DEVELOPMENT_TEAM')])
    expect(inspectPrivacy('DEVELOPMENT_TEAM = $(HACHIMI_TEAM_ID);', 'apps/web/ios/App/App.xcodeproj/project.pbxproj')).toEqual([])
    expect(inspectPrivacy('"APNS_TEAM_ID": "AB12CD34EF",', 'apps/push-relay/wrangler.jsonc')).toEqual([expect.stringContaining('APNS_TEAM_ID')])
    expect(inspectPrivacy('| `APNS_TEAM_ID` | `AB12CD34EF` |', 'apps/push-relay/README.md')).toEqual([expect.stringContaining('APNS_TEAM_ID')])
    expect(inspectPrivacy('"APNS_TEAM_ID": "REPLACE_WITH_APPLE_TEAM_ID",', 'apps/push-relay/wrangler.jsonc')).toEqual([])
    expect(inspectPrivacy("APNS_TEAM_ID: 'TEAMW12345',", 'apps/push-relay/tests/relay.test.ts')).toEqual([])
    expect(inspectPrivacy('ssh ubuntu@' + publicIp, 'docs/NOTE.md')).toEqual([expect.stringContaining('非保留公网 IPv4')])
    expect(inspectPrivacy('ssh ubuntu@203.0.113.10 and 192.168.1.5 and 8.8.8.8', 'docs/NOTE.md')).toEqual([])
    expect(inspectPrivacy('', '.env', { strictFileName: true })).toEqual([expect.stringContaining('敏感本地/凭据文件')])
    expect(inspectPrivacy('', 'docs/HANDOFF.md', { strictFileName: true })).toEqual([expect.stringContaining('敏感本地/凭据文件')])
    expect(inspectPrivacy('', 'apps/push-relay/wrangler.local.jsonc', { strictFileName: true })).toEqual([expect.stringContaining('敏感本地/凭据文件')])
    expect(inspectPrivacy('', '.env.example', { strictFileName: true })).toEqual([])

    await fixture({
      'docs/LEAK.md': 'Link: [a](' + macUserPath + '/a.md)\n',
      'docs/HANDOFF.md': 'Ignored local handoff ' + macUserPath + '\n',
      'apps/push-relay/wrangler.local.jsonc': '{"vars":{"APNS_TEAM_ID":"AB12CD34EF"}}\n',
      'apps/push-relay/wrangler.jsonc': '{"vars":{"APNS_TEAM_ID":"AB12CD34EF"}}\n',
      'docs/CLEAN.md': 'Link: [a](./README.md) and 203.0.113.9\n',
    }, async (root) => {
      const { violations } = await checkRepoGuards(root)
      expect(violations.sort()).toEqual([
        expect.stringContaining('apps/push-relay/wrangler.jsonc:1'),
        expect.stringContaining('docs/LEAK.md:1'),
      ])
    })
  })
})

describe('dependency-cruiser architecture', () => {
  const files = {
    'package.json': '{"type":"module"}',
    'node_modules/@agentclientprotocol/sdk/index.js': source,
    'node_modules/@tauri-apps/api/index.js': source,
    'node_modules/zod/index.js': source,
    'node_modules/better-sqlite3/index.js': source,
    'packages/protocol/src/probe.ts': 'import "node:fs"; import "zod"; import "../../../apps/web/src/framework/core.ts"',
    'apps/web/src/framework/core.ts': 'import "../product/probe.ts"',
    'apps/web/src/product/probe.ts': 'import "@tauri-apps/api"; import "node:net"; import "../framework/core.ts"',
    'apps/web/src/probe.ts': 'import "@agentclientprotocol/sdk"; import type { Marker } from "../../server/src/acp/client.ts"',
    'apps/server/src/acp/client.ts': 'export type Marker = string; import "../http/core.ts"; import "../push/core.ts"',
    'apps/server/src/acp/process-launcher.ts': 'import "node:child_process"',
    'apps/server/src/http/core.ts': 'import "../db/core.ts"; import "../acp/client.ts"; import "../push/core.ts"; import "../services/core.ts"; import "node:sqlite"',
    'apps/server/src/services/core.ts': 'import "../http/core.ts"; import "../db/core.ts"',
    'apps/server/src/proactive/core.ts': 'import "../http/core.ts"',
    'apps/server/src/push/core.ts': 'import "child_process"; import "better-sqlite3"; import "../http/core.ts"',
    'apps/server/src/db/core.ts': 'import "node:sqlite"; import "better-sqlite3"; import "../services/core.ts"',
    'apps/server/src/security/core.ts': 'import "../http/core.ts"',
    'apps/server/src/workspace/core.ts': 'import "../services/core.ts"',
    'tools/hachimi-ctl/src/isolated-process.ts': 'import "node:child_process"',
    'tools/hachimi-ctl/src/probe.ts': 'import "node:child_process"',
  }

  it('rejects the forbidden matrix and accepts the documented exceptions', async () => {
    await fixture(files, async (root) => {
      const previousDirectory = process.cwd()
      let violations
      try {
        process.chdir(root)
        const { output } = await cruise(['apps', 'packages', 'tools'], {
          ...config.options, tsConfig: undefined,
          validate: true, ruleSet: { forbidden: config.forbidden },
        }, config.options.enhancedResolveOptions)
        violations = output.summary.violations.map(({ from, to, rule }) => [rule.name, from, to])
      } finally {
        process.chdir(previousDirectory)
      }
      expect(violations.sort()).toEqual([
        ['protocol-only-zod', 'packages/protocol/src/probe.ts', 'fs'],
        ['protocol-only-zod', 'packages/protocol/src/probe.ts', 'apps/web/src/framework/core.ts'],
        ['web-no-server-or-acp', 'apps/web/src/probe.ts', 'node_modules/@agentclientprotocol/sdk/index.js'],
        ['web-no-server-or-acp', 'apps/web/src/probe.ts', 'apps/server/src/acp/client.ts'],
        ['product-use-framework', 'apps/web/src/product/probe.ts', 'node_modules/@tauri-apps/api/index.js'],
        ['product-use-framework', 'apps/web/src/product/probe.ts', 'net'],
        ['framework-no-product', 'apps/web/src/framework/core.ts', 'apps/web/src/product/probe.ts'],
        ['http-use-services', 'apps/server/src/http/core.ts', 'apps/server/src/db/core.ts'],
        ['http-use-services', 'apps/server/src/http/core.ts', 'apps/server/src/acp/client.ts'],
        ['http-use-services', 'apps/server/src/http/core.ts', 'apps/server/src/push/core.ts'],
        ['low-level-no-services-or-http', 'apps/server/src/db/core.ts', 'apps/server/src/services/core.ts'],
        ['low-level-no-services-or-http', 'apps/server/src/security/core.ts', 'apps/server/src/http/core.ts'],
        ['low-level-no-services-or-http', 'apps/server/src/workspace/core.ts', 'apps/server/src/services/core.ts'],
        ['services-no-http', 'apps/server/src/services/core.ts', 'apps/server/src/http/core.ts'],
        ['services-no-http', 'apps/server/src/proactive/core.ts', 'apps/server/src/http/core.ts'],
        ['services-no-http', 'apps/server/src/push/core.ts', 'apps/server/src/http/core.ts'],
        ['acp-no-http-or-push', 'apps/server/src/acp/client.ts', 'apps/server/src/http/core.ts'],
        ['acp-no-http-or-push', 'apps/server/src/acp/client.ts', 'apps/server/src/push/core.ts'],
        ['spawn-only-through-launchers', 'apps/server/src/push/core.ts', 'child_process'],
        ['spawn-only-through-launchers', 'tools/hachimi-ctl/src/probe.ts', 'child_process'],
        ['sqlite-only-in-db', 'apps/server/src/http/core.ts', 'node:sqlite'],
        ['sqlite-only-in-db', 'apps/server/src/push/core.ts', 'node_modules/better-sqlite3/index.js'],
      ].sort())
    })
  })
})
