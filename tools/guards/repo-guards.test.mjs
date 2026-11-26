import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { cruise } from 'dependency-cruiser'
import { describe, expect, it } from 'vitest'
import config from '../../.dependency-cruiser.cjs'
import { checkRepoGuards, inspectSource } from './check-repo-guards.mjs'

const source = 'export const value = 1\n'
const redLine = '/' + '* eslint-disable-next-line @typescript-eslint/no-explicit-any -- bypass *' + '/\n'
const long = '\n'.repeat(401)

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
    expect(inspectSource('\r\n'.repeat(400), 'apps/server/src/exact.ts')).toEqual([])
    expect(inspectSource(long, 'apps/server/src/large.ts')).toEqual([expect.stringContaining('401 行')])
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
      'apps/server/src/oversize.ts': long,
    }, async (root) => {
      const { violations } = await checkRepoGuards(root)
      expect(violations).toEqual([expect.stringContaining('apps/server/src/oversize.ts')])
    })
  })

  it('checks authored native code and leaves literal URLs intact', () => {
    expect(inspectSource(long, 'apps/desktop/src-tauri/src/large.rs')).toHaveLength(1)
    expect(inspectSource('/' + '/ hidden', 'apps/web/ios/App/App/SceneDelegate.swift')).toHaveLength(1)
    expect(inspectSource('let url = "https://example.com/"', 'apps/desktop/src-tauri/src/main.rs')).toEqual([])
    expect(inspectSource('#!/usr/bin/env bash\n' + '# hidden', 'deploy/setup.sh')).toHaveLength(1)
    expect(inspectSource('#!/usr/bin/env bash\n' + 'home="$HOME"; count=$#', 'deploy/setup.sh')).toEqual([])
  })

  it('rejects HTML and CSS comments while permitting CSS string literals', () => {
    expect(inspectSource('<!' + '-- hidden --' + '>', 'apps/web/index.html')).toHaveLength(1)
    expect(inspectSource('/' + '* hidden *' + '/', 'apps/web/src/styles.css')).toHaveLength(1)
    expect(inspectSource('div { content: "' + '/' + '* value *' + '/"; }', 'apps/web/src/styles.css')).toEqual([])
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
    'apps/web/src/framework/core.ts': source,
    'apps/web/src/product/probe.ts': 'import "@tauri-apps/api"; import "node:net"; import "../framework/core.ts"',
    'apps/web/src/probe.ts': 'import "@agentclientprotocol/sdk"; import type { Marker } from "../../server/src/acp/client.ts"',
    'apps/server/src/acp/client.ts': 'export type Marker = string; import "../http/core.ts"; import "../push/core.ts"',
    'apps/server/src/acp/process-launcher.ts': 'import "node:child_process"',
    'apps/server/src/http/core.ts': 'import "../db/core.ts"; import "../acp/client.ts"; import "../push/core.ts"; import "../services/core.ts"; import "node:sqlite"',
    'apps/server/src/services/core.ts': source,
    'apps/server/src/push/core.ts': 'import "child_process"; import "better-sqlite3"',
    'apps/server/src/db/core.ts': 'import "node:sqlite"; import "better-sqlite3"',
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
        ['http-use-services', 'apps/server/src/http/core.ts', 'apps/server/src/db/core.ts'],
        ['http-use-services', 'apps/server/src/http/core.ts', 'apps/server/src/acp/client.ts'],
        ['http-use-services', 'apps/server/src/http/core.ts', 'apps/server/src/push/core.ts'],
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
