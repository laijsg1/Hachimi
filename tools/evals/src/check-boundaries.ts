import { strict as assert } from 'node:assert'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { cruise } from 'dependency-cruiser'
import { ESLint } from 'eslint'
import { z } from 'zod'
import { repository } from './core/storage.ts'

const names = ['evals-contracts-pure', 'evals-core-no-product', 'product-no-evals'] as const
const configSchema = z.object({
  forbidden: z.array(z.object({
    name: z.string(), severity: z.literal('error'),
    from: z.object({ path: z.string().optional() }),
    to: z.object({ path: z.string().optional(), reachable: z.boolean().optional() }),
  })),
})
const resultSchema = z.object({
  modules: z.array(z.object({ source: z.string(), dependencies: z.array(z.object({ resolved: z.string() })) })),
  summary: z.object({ violations: z.array(z.object({ rule: z.object({ name: z.string() }) })) }),
})
const broken = {
  'tools/evals/src/contracts/forbidden.ts': "import '../core/bridge.ts'\n",
  'tools/evals/src/core/bridge.ts': "import '../adapters/shim.ts'\n",
  'tools/evals/src/adapters/shim.ts': "import '../../../../apps/server/src/product.ts'\n",
  'apps/server/src/product.ts': "import '../../../tools/evals/src/contracts/allowed.ts'\n",
  'tools/evals/src/contracts/allowed.ts': "export const value = 1\n",
}
const productHarnessExportPath = 'apps/server/src/product-harness-exports.ts'
const productModulePrefix = 'tools/evals/src/adapters/hachimi/product-'
const publicProductBridgePath = 'tools/evals/src/adapters/hachimi/public-product-bridge.ts'

function isProductHarnessModule(source: string): boolean {
  return source.startsWith(productModulePrefix) || source === publicProductBridgePath
}

export function checkProductHarnessDependencies(
  modules: readonly { source: string; dependencies: readonly { resolved: string }[] }[],
): number {
  const productModules = modules.filter(({ source }) => isProductHarnessModule(source))
  for (const mod of productModules) {
    for (const dep of mod.dependencies) {
      if (dep.resolved.startsWith('apps/server/')) {
        assert.equal(
          dep.resolved,
          productHarnessExportPath,
          `${mod.source} must only import server functionality via @hachimi/server/product-harness, found ${dep.resolved}`,
        )
      }
      assert.ok(
        !/^(?:node:)?(?:sqlite|child_process)$|better-sqlite3/u.test(dep.resolved),
        `${mod.source} must not import sqlite or child_process directly, found ${dep.resolved}`,
      )
    }
  }
  assert.ok(productModules.length >= 5, 'Product harness modules absent from dependency graph')
  assert.ok(
    productModules.some(({ source }) => source === publicProductBridgePath),
    'public-product-bridge.ts absent from dependency graph',
  )
  assert.ok(
    productModules.flatMap(({ dependencies }) => dependencies).some(({ resolved }) => resolved === productHarnessExportPath),
    'Product harness export absent from real dependency graph',
  )
  return productModules.length
}

export function assertProductHarnessSpecifiers(filePath: string, sourceText: string): void {
  const importPattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gu
  for (const match of sourceText.matchAll(importPattern)) {
    const specifier = match[1]!
    if (specifier.startsWith('@hachimi/server')) {
      assert.equal(
        specifier,
        '@hachimi/server/product-harness',
        `${filePath} must only import @hachimi/server/product-harness, found ${specifier}`,
      )
    }
    assert.ok(
      !/(?:^|\/)apps\/server\//u.test(specifier),
      `${filePath} must not import internal apps/server paths, found ${specifier}`,
    )
    assert.ok(
      !/^(?:node:)?(?:sqlite|child_process)$|better-sqlite3/u.test(specifier),
      `${filePath} must not import ${specifier}`,
    )
  }
}

export async function checkBoundaries() {
  const config = configSchema.parse(createRequire(import.meta.url)(join(repository, '.dependency-cruiser.cjs')))
  const rules = config.forbidden.filter((rule) => names.some((name) => name === rule.name))
  assert.equal(rules.length, names.length)
  assert.ok(rules.every((rule) => rule.to.reachable))
  const eslint = new ESLint({ cwd: repository })
  const lintCases = [
    ['tools/evals/src/contracts/types.ts', "export { x } from '../core/dataset.ts'", names[0]],
    ['tools/evals/src/contracts/types.ts', "import type { X } from '@hachimi/server/evals'", names[0]],
    ['tools/evals/src/core/dataset.ts', "import x from '../adapters/registry.ts'", names[1]],
    ['tools/evals/src/core/dataset.ts', "export * from '../../../../apps/server/src/eval-exports.ts'", names[1]],
    ['apps/server/src/eval-exports.ts', "import { x } from '../../../tools/evals/src/cli.ts'", names[2]],
    ['packages/protocol/src/v2.ts', "export * from '@hachimi/evals'", names[2]],
    ['apps/composio-broker/src/db/probe.ts', "export * from '@hachimi/evals'", names[2]],
    ['tools/evals/src/core/dataset.ts', "import type { X } from '../contracts/types.ts'", null],
    ['tools/evals/src/contracts/targets.ts', "export * from './types.ts'", null],
  ] as const
  for (const [filePath, snippet, name] of lintCases) {
    const [result] = await eslint.lintText(snippet, { filePath })
    assert.ok(result)
    if (name) assert.ok(result.messages.some((message) => message.ruleId === '@typescript-eslint/no-restricted-imports' &&
      message.message.includes(name) && message.severity === 2), name + ' failed ESLint probe at ' + filePath + ': ' + JSON.stringify(result.messages))
    else assert.equal(result.errorCount + result.warningCount, 0, JSON.stringify(result.messages))
  }
  let rejected = 0
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-eval-boundaries-')))
  try {
    for (const [path, body] of Object.entries(broken)) {
      const file = join(fixture, path)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, body)
    }
    const test = await cruise(['apps', 'tools'], {
      baseDir: fixture, validate: true, ruleSet: { forbidden: rules }, outputType: 'json', tsPreCompilationDeps: true,
    })
    const violations = resultSchema.parse(JSON.parse(String(test.output))).summary.violations
    rejected = violations.length
    for (const name of names) assert.ok(violations.some(({ rule }) => rule.name === name), 'Dependency graph did not reject ' + name)
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
  const actual = await cruise(['apps', 'packages', 'tools/evals/src'], {
    baseDir: repository, validate: true, ruleSet: { forbidden: rules }, outputType: 'json', tsPreCompilationDeps: true,
    doNotFollow: { path: '(^|/)node_modules/' },
    exclude: { path: '(^|/)(?:dist|coverage|playwright-report|test-results|\.git)(?:/|$)|^apps/web/ios/|^apps/desktop/src-tauri/target/' },
  }, { exportsFields: ['exports'], conditionNames: ['import', 'node', 'default'] })
  const graph = resultSchema.parse(JSON.parse(String(actual.output)))
  assert.deepEqual(graph.summary.violations, [])
  const evalModules = graph.modules.filter(({ source }) => source.startsWith('tools/evals/'))
  assert.ok(evalModules.length >= 15)
  assert.ok(evalModules.flatMap(({ dependencies }) => dependencies).some(({ resolved }) =>
    resolved.endsWith('apps/server/src/eval-exports.ts')), 'Server export absent from real dependency graph')
  assert.ok(evalModules.every(({ dependencies }) => dependencies.every(({ resolved }) =>
    !/^(?:node:)?(?:sqlite|child_process)$|better-sqlite3/u.test(resolved))))
  const productHarnessModules = checkProductHarnessDependencies(graph.modules)
  const hachimiDir = join(repository, 'tools/evals/src/adapters/hachimi')
  const productFiles = (await readdir(hachimiDir)).filter(
    (name) => (name.startsWith('product-') || name === 'public-product-bridge.ts') && name.endsWith('.ts'),
  )
  assert.ok(productFiles.length >= 5)
  assert.ok(productFiles.includes('public-product-bridge.ts'))
  for (const fileName of productFiles) {
    const filePath = join(hachimiDir, fileName)
    assertProductHarnessSpecifiers(filePath, await readFile(filePath, 'utf8'))
  }
  return { names, eslintProbes: lintCases.length, dependencyViolationsRejected: rejected,
    evalModules: evalModules.length, productHarnessModules, actualViolations: graph.summary.violations.length }
}
