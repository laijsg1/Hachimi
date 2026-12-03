import { ESLint } from 'eslint'
import { beforeAll, describe, expect, it } from 'vitest'

const eslint = new ESLint()
const product = 'apps/web/src/product/probe.tsx'
const serverService = 'apps/server/src/services/probe.ts'
const serverDb = 'apps/server/src/db/probe.ts'
const scenario = 'tools/hachimi-ctl/tests/probe.test.ts'
const sdk = '@agentclientprotocol/sdk'
const child = 'node:child_process'
const comment = (text) => '/' + '* ' + text + ' *' + '/\n'
const lint = async (filePath, source) => {
  const [result] = await eslint.lintText(source, { filePath })
  return result.messages.map(({ ruleId, message }) => ({ ruleId, message }))
}

describe('ESLint trust rules', () => {
  beforeAll(async () => {
    await lint(product, 'export const warmup = 1')
  }, 20_000)

  it.each([
    [product, 'export const same = (a: number, b: number) => a == b', 'eqeqeq'],
    [product, 'export function dead() { return 1; const x = 2; return x }', 'no-unreachable'],
    [product, 'import { useState } from "react"; export function Bad({ ok }: { ok: boolean }) { if (ok) { const [v] = useState(0); return v } return 1 }', 'react-hooks/rules-of-hooks'],
    ['apps/web/src/framework/probe.ts', 'import { useEffect } from "react"; export function useBad(id: string) { useEffect(() => { console.log(id) }, []) }', 'react-hooks/exhaustive-deps'],
    ['apps/server/src/http/probe.ts', 'async function run() { return 1 }; export function trigger() { run() }', '@typescript-eslint/no-floating-promises'],
    [product, 'import { useEffect as run } from "react"', 'hachimi/no-product-effect'],
    [product, 'import * as React from "react"; React["useEffect"](() => {})', 'hachimi/no-product-effect'],
    [product, 'import React from "react"; const { useEffect: run } = React', 'hachimi/no-product-effect'],
    [product, 'document["cookie"]', 'hachimi/no-web-platform'],
    ['apps/web/src/framework/probe.ts', 'window["confirm"]("ok")', 'hachimi/no-web-platform'],
    [product, 'const { alert: native } = globalThis; native("x")', 'hachimi/no-web-platform'],
    [product, 'new WebSocket("ws://127.0.0.1")', 'hachimi/no-product-transport'],
    [product, 'window.fetch("/somewhere")', 'hachimi/no-product-transport'],
    [product, 'void import("@tauri-apps/api/core")', 'hachimi/no-product-transport'],
    [product, 'export const x = <textarea onKeyDown={() => {}} />', 'hachimi/no-native-textarea-keyboard'],
    [product, 'void import("' + sdk + '/unstable")', 'hachimi/no-web-server'],
    [product, 'import type { X } from "../../../server/src/acp/acp-client.ts"', 'hachimi/no-web-server'],
    ['apps/web/src/probe.ts', 'import x from "@hachimi/server/acp/client"', 'hachimi/no-web-server'],
    ['apps/server/src/acp/probe.ts', 'import { spawn } from "' + child + '"', 'hachimi/no-spawn'],
    ['tools/fake-agy/src/probe.ts', 'process.getBuiltinModule("child_process")', 'hachimi/no-spawn'],
    ['apps/server/src/http/probe.ts', 'import { DatabaseSync } from "node:sqlite"', 'hachimi/no-sqlite'],
    ['apps/server/src/http/probe.ts', 'import db from "better-sqlite3"', 'hachimi/no-sqlite'],
    ['apps/server/src/http/probe.ts', 'import db from "bun:sqlite"', 'hachimi/no-sqlite'],
    ['apps/composio-broker/src/probe.ts', 'import { DatabaseSync } from "node:sqlite"', 'hachimi/no-sqlite'],
    ['apps/composio-broker/src/db/probe.ts', 'import db from "better-sqlite3"', 'no-restricted-imports'],
    [product, 'export let value: any', '@typescript-eslint/no-explicit-any'],
    [product, '/' + '/ @ts-ignore\nexport const value = 1', 'hachimi/no-redline-directives'],
    [product, '/' + '/ @ts-nocheck\nexport const value = 1', 'hachimi/no-redline-directives'],
    [product, '/' + '/ @ts-expect-error\nexport const value = 1', 'hachimi/no-redline-directives'],
    [product, comment('eslint-disable-next-line hachimi/no-spawn -- workaround') + 'import { spawn } from "' + child + '"', 'hachimi/no-redline-directives'],
    [product, comment('eslint-disable-next-line hachimi/no-product-transport -- workaround') + 'fetch("/somewhere")', 'hachimi/no-redline-directives'],
    [product, comment('eslint-disable-next-line hachimi/no-product-effect') + 'import { useEffect } from "react"', 'hachimi/no-redline-directives'],
    [product, comment('eslint eqeqeq: off') + 'export const value = 1', 'hachimi/no-redline-directives'],
    [product, comment('eslint-disable no-debugger') + 'debugger', '@eslint-community/eslint-comments/require-description'],
    [scenario, 'await page.waitForTimeout(100)', 'hachimi/no-fixed-wait'],
    [scenario, 'import { setTimeout as sleep } from "node:timers/promises"', 'hachimi/no-fixed-wait'],
    [scenario, 'import * as timers from "node:timers/promises"', 'hachimi/no-fixed-wait'],
    [scenario, 'import * as timers from "timers/promises"', 'hachimi/no-fixed-wait'],
    [scenario, 'await scheduler.wait(50)', 'hachimi/no-fixed-wait'],
    [scenario, 'Atomics.wait(view, 0, 0, 50)', 'hachimi/no-fixed-wait'],
    [serverService, 'export const opts = { systemPromptAppend: "x " + Date.now() }', 'hachimi/no-prompt-cache-breaker'],
    [serverService, 'declare const randomUUID: () => string; export const opts = { systemPrompt: { append: randomUUID() } }', 'hachimi/no-prompt-cache-breaker'],
    [serverService, 'declare const randomUUID: () => string; declare const url: string; export const mcp = { type: "http", name: "coord_" + randomUUID(), url }', 'hachimi/no-prompt-cache-breaker'],
    [serverService, 'declare const task: { id: string }; declare const url: string; export const mcp = { type: "http", name: "coord_" + task.id, url }', 'hachimi/no-prompt-cache-breaker'],
    [serverService, 'declare const count: number; declare const url: string; export const mcp = { type: "http", name: "hachimi_" + count, url }', 'hachimi/no-prompt-cache-breaker'],
    [serverService, 'declare const servers: unknown[]; declare const url: string; export const mcp = { type: "http", name: "hachimi_" + servers.length, url }', 'hachimi/no-prompt-cache-breaker'],
    [serverService, 'export const envKey = "AGY_CLI_AUTO_COMPACT_OVERRIDE"', 'hachimi/no-prompt-cache-breaker'],
    [serverService, 'declare const client: { newSession(cwd: string): Promise<void> }; export const run = (cwd: string) => client.newSession(cwd)', 'hachimi/no-prompt-cache-breaker'],
    [serverService, 'const conn = { get live() { return true }, id: 1 }; export const bad = { ...conn }', 'hachimi/no-spread-live-getters'],
    [serverDb, 'declare const db: { prepare(sql: string): { all(): unknown[] } }; const rows = db.prepare("UPDATE steer_queue SET status = 1 RETURNING instruction").all(); export const x = rows.at(-1)', 'hachimi/no-unordered-sql-returning'],
    [serverDb, 'declare const db: { prepare(sql: string): { all(): unknown[] } }; export const x = db.prepare("DELETE FROM t RETURNING id").all()[0]', 'hachimi/no-unordered-sql-returning'],
    [serverDb, 'declare const db: { prepare(sql: string): { all(): Array<{ id: string }> } }; const rows = db.prepare("UPDATE t SET x = 1 RETURNING id").all(); export const x = rows.filter(Boolean).at(-1)', 'hachimi/no-unordered-sql-returning'],
    [serverService, 'declare function cleanWorkerDirs(dir: string): Promise<void>; declare function finishPurgedBinding(db: unknown, scope: string, now: number): void; declare const db: unknown; export async function run(dir: string, scope: string, now: number) { await cleanWorkerDirs(dir).catch(() => undefined); finishPurgedBinding(db, scope, now) }', 'hachimi/no-swallowed-cleanup-before-commit'],
    [serverService, 'declare function rm(dir: string): Promise<void>; declare const db: { prepare(sql: string): { run(): void } }; export async function run(dir: string) { await rm(dir).catch(() => {}); db.prepare("DELETE FROM t").run() }', 'hachimi/no-swallowed-cleanup-before-commit'],
  ])('rejects %s with %s as %s', async (filename, source, ruleId) => {
    expect(await lint(filename, source)).toEqual(expect.arrayContaining([expect.objectContaining({ ruleId })]))
  })

  it.each([
    ['packages/protocol/src/probe.ts', '// concise explanation\nexport const value = 1'],
    [product, comment('concise block explanation') + 'export const value = 1'],
    [product, comment('* concise JSDoc') + 'export const value = 1'],
    ['tools/fake-agy/src/probe.ts', '#!/usr/bin/env node\nconst value = "https://example.test"'],
    [product, '/' + '/ @ts-expect-error invalid argument tests the narrow overload\nconst value: number = ""'],
    [product, comment('eslint-disable no-debugger -- example exercises the diagnostic') + 'debugger'],
    [product, comment('eslint-disable-next-line hachimi/no-product-effect -- 第三方焦点同步需要一次性副作用') + 'import { useEffect } from "react"'],
    [scenario, comment('eslint-disable-next-line hachimi/no-fixed-wait -- 验证底层防抖时间窗') + 'await scheduler.wait(50)'],
    [product, 'export const value = <textarea />'],
    ['apps/web/src/framework/probe.ts', 'import { useEffect } from "react"; const socket = new WebSocket("ws://127.0.0.1")'],
    ['apps/server/src/acp/process-launcher.ts', 'import { spawn } from "' + child + '"'],
    ['tools/hachimi-ctl/src/isolated-process.ts', 'import { spawn } from "' + child + '"'],
    ['apps/server/src/db/probe.ts', 'import { DatabaseSync } from "node:sqlite"'],
    ['apps/composio-broker/src/db/probe.ts', 'import { DatabaseSync } from "node:sqlite"'],
    [serverService, 'declare function readBody(): string; export const opts = { systemPromptAppend: readBody() }'],
    [serverService, 'declare const url: string; declare const digest: string; export const servers = [{ type: "http", name: "hachimi_coord", url }, { type: "http", name: "hachimi_c_" + digest, url }]'],
    ['apps/server/src/acp/router-acp-executor.ts', 'declare const client: { newSession(cwd: string): Promise<void> }; export const run = (cwd: string) => client.newSession(cwd)'],
    [serverService, 'const data = { live: true, id: 1 }; export const ok = { ...data }'],
    [serverService, 'const conn = { get live() { return true }, id: 1 }; export const ok = { get live() { return conn.live }, id: conn.id }'],
    [serverDb, 'declare const db: { prepare(sql: string): { get(id: number): unknown } }; export const row = db.prepare("UPDATE t SET x = 1 WHERE id = ? RETURNING *").get(1)'],
    [serverDb, 'declare const db: { prepare(sql: string): { all(): Array<{ id: string }> } }; const rows = db.prepare("UPDATE t SET x = 1 RETURNING id").all(); export const ids = rows.map((r) => r.id)'],
    [serverDb, 'declare const db: { prepare(sql: string): { all(): Array<{ id: string }> } }; const rows = db.prepare("DELETE FROM t RETURNING id").all(); export const first = rows.sort((a, b) => a.id.localeCompare(b.id)).at(0)'],
    [serverService, 'declare function cleanWorkerDirs(dir: string): Promise<void>; declare function finishPurgedBinding(db: unknown, scope: string, now: number): void; declare const db: unknown; export async function run(dir: string, scope: string, now: number) { try { await cleanWorkerDirs(dir); finishPurgedBinding(db, scope, now) } catch {} }'],
    [serverService, 'declare function cleanWorkerDirs(dir: string): Promise<void>; declare function rm(dir: string): Promise<void>; declare function finishPurgedBinding(db: unknown, scope: string, now: number): void; declare const db: unknown; export async function run(dir: string, scope: string, now: number) { try { await cleanWorkerDirs(dir) } finally { await rm(dir).catch(() => undefined); finishPurgedBinding(db, scope, now) } }'],
    ['apps/server/src/acp/probe.ts', 'declare const options: { cleanup?(home: string): Promise<void> }; declare const session: { finish(id: string): Promise<boolean> }; export async function seal(home: string, id: string) { await options.cleanup?.(home).catch(() => undefined); return session.finish(id) }'],
    [serverService, comment('eslint-disable-next-line hachimi/no-prompt-cache-breaker -- 测试探针验证豁免生效') + 'export const envKey = "AGY_CLI_AUTO_COMPACT_OVERRIDE"'],
    [serverService, 'const conn = { get live() { return true }, id: 1 };\n' + comment('eslint-disable-next-line hachimi/no-spread-live-getters -- 测试探针验证豁免生效') + 'export const ok = { ...conn }'],
    [serverDb, 'declare const db: { prepare(sql: string): { all(): unknown[] } }; const rows = db.prepare("DELETE FROM t RETURNING id").all();\n' + comment('eslint-disable-next-line hachimi/no-unordered-sql-returning -- 测试探针验证豁免生效') + 'export const x = rows.at(-1)'],
    [serverService, 'declare function cleanWorkerDirs(dir: string): Promise<void>; declare function finishPurgedBinding(db: unknown, scope: string, now: number): void; declare const db: unknown; export async function run(dir: string, scope: string, now: number) {\n' + comment('eslint-disable-next-line hachimi/no-swallowed-cleanup-before-commit -- 测试探针验证豁免生效') + 'await cleanWorkerDirs(dir).catch(() => undefined); finishPurgedBinding(db, scope, now) }'],
  ])('accepts allowed source for %s', async (filename, source) => {
    expect(await lint(filename, source)).toEqual([])
  })

  it('points advisory violations to a reasoned inline exemption', async () => {
    expect(await lint(product, 'import { useEffect } from "react"')).toEqual([
      { ruleId: 'hachimi/no-product-effect', message: expect.stringContaining('eslint-disable-next-line') },
    ])
  })

  it('excludes vendor and generated source', async () => {
    expect(await eslint.isPathIgnored('apps/web/src/framework/vendor/upstream.ts')).toBe(true)
    expect(await eslint.isPathIgnored('apps/server/src/entity.generated.ts')).toBe(true)
  })
})

describe('holdout output red line', () => {
  const probe = 'tools/evals/src/core/probe.ts'
  const ruleId = 'hachimi/no-holdout-detail-output'
  it.each([
    "putJSON(join(dir, 'records.local.json'), records)",
    "fs.writeFile(resolve(dir, 'telemetry.local.json'), rows)",
    "const p = join(dir, 'outputs.local.jsonl'); fs.createWriteStream(p)",
    "const suffix = '.answers.json'; fs.appendFileSync(id + suffix, body)",
    "if (split === 'holdout') putJSON(join(dir, 'records.local.json'), records)",
    "if (manifest.split === 'holdout') fs.writeFileSync(join(dir, 'extra.json'), body)",
    "if (split !== 'holdout') run(); else fs.appendFile(join(dir, 'manifest.json', filename), body)",
    "manifest.split !== 'holdout' ? ok : writeFile(`report.json${suffix}`, rows)",
    "if (split === 'dev' || ready) putJSON('records.json', records)",
    "if (split === 'holdout') { if (split === 'dev') writeFile('outputs.jsonl', body) }",
    "const p = 'manifest.json'; { const p = 'telemetry.local.json'; putJSON(p, rows) }",
    "const schema = z.object({ split: z.literal('dev') }); putJSON('memory-judge.local.json', body)",
    "z.object({ split: z.enum(['dev', 'holdout']) }).parse(raw); putJSON('memory-judge.local.json', body)",
    "z.object({ split: z.literal('dev') }).safeParse(raw); putJSON('memory-judge.local.json', body)",
    "if (ready) z.object({ split: z.literal('dev') }).parse(raw); putJSON('memory-judge.local.json', body)",
    "z.object({ split: z.literal('dev') }).parse(raw); if (split === 'holdout') putJSON('judge-' + id, body)",
    ...['records', 'intervals', 'diagnostics', 'outputs', 'outputLines', 'rawOutput', 'judgments', 'pareto',
      'cases', 'samples', 'outcomes', 'rows', 'metrics'].map((key) => "const result = manifest.split === 'holdout' ? { " + key + ": score." + key + " } : score"),
    "if (split === 'holdout') result = { metrics: { overallDelta, ...score.metrics } }",
    "putJSON(join(dir, 'aggregate.local.json'), { manifest, suites: scores })",
    "putJSON(join(dir, 'report.json'), records)",
    "const suites = split === 'holdout' ? scores : scores; putJSON('aggregate.local.json', { manifest, suites })",
    "const summary = { suites: split === 'holdout' ? project(scores) : scores, diagnostics }; putJSON('report.json', summary)",
    "function runSuite(split) { putJSON(join(dir, unknownName), rows) }",
    "const key = 'intervals'; if (split === 'holdout') obj = { [key]: score.intervals }",
    "const summary = split === 'holdout' ? { manifest, suites: scores } : scores; putJSON('report.json', summary)",
    "import { report } from './reporter.ts'; const copy = rows; putJSON('report.json', { ...report(manifest, scores), telemetry: copy })",
    "import { report } from './reporter.ts'; putJSON('report.json', report(manifest, scores, diagnostics, rows))",
    "if (split === 'holdout') putJSON('manifest.json', records)",
    "const suites = split === 'holdout' ? Object.assign({}, scores) : scores; putJSON('aggregate.local.json', { suites })",
    "function report() { return scores }; putJSON('report.json', report())",
  ])('rejects %s', async (source) => {
    expect(await lint(probe, source)).toContainEqual(expect.objectContaining({ ruleId }))
  })

  it.each([
    "if (split !== 'holdout') await putJSON(join(dir, 'records.local.json'), records)",
    "if (split !== 'holdout' && safeTelemetry) await putJSON(join(dir, 'telemetry.local.json'), rows)",
    "if (split === 'dev') await writeFile(join(dir, 'outputs.local.jsonl'), body)",
    "if (split === 'dev' || split === 'local') await putJSON(join(root, 'cache', id + '.answers.json'), answers)",
    "const p = resolve(dir, 'records.json'); !(manifest.split === 'holdout') && fs.writeFileSync(p, body)",
    "['dev', 'local'].includes(split) ? fs.appendFile(`judge-${id}`, body) : skip()",
    "if (split === 'redline') fs.createWriteStream('outputs.jsonl')",
    "function save() { if (split === 'holdout') return; putJSON('records.local.json', records) }",
    "function save() { if (split !== 'dev') throw Error(); putJSON('outputs.local.jsonl', rows) }",
    "function save() { if (split !== 'dev' && split !== 'local') { return }; putJSON('judge-' + id, body) }",
    "const suites = split === 'holdout' ? mapVerdicts(scores) : scores; await putJSON(join(dir, 'aggregate.local.json'), { manifest, suites })",
    "function save(raw) { const manifest = z.object({ split: z.literal('dev') }).parse(raw); putJSON('memory-judge.local.json', result) }",
    "if (to.manifest.split === 'holdout') { suites[name] = { metrics: { overallDelta: 0 }, failedGates: [], verdict: 'pass' } }",
    "const p = join(dir, 'holdout-access.log'); if (manifest.split === 'holdout') fs.appendFile(p, entry)",
    "const suites = (() => { if (split === 'holdout') return project(scores); return scores })(); putJSON('report.json', { manifest, suites })",
    "import { report } from './reporter.ts'; const summary = report(manifest, scores, diagnostics, counts); putJSON('report.json', summary)",
  ])('accepts %s', async (source) => {
    expect(await lint(probe, source)).toEqual([])
  })

  it.each([
    "export function report(manifest, scores) { if (debug) return scores; return manifest.split === 'holdout' ? project(scores) : scores }",
    "export const report = (manifest, scores) => scores",
  ])('requires the shared reporter to redact every holdout return: %s', async (source) => {
    const file = 'tools/evals/src/core/reporter.ts'
    expect(await lint(file, source)).toContainEqual(expect.objectContaining({ ruleId }))
  })

  it('rejects a reasoned directive that disables the rule', async () => {
    const source = comment('eslint-disable-next-line ' + ruleId + ' -- bypass') + "putJSON('records.json', records)"
    expect(await lint(probe, source)).toContainEqual(expect.objectContaining({ ruleId: 'hachimi/no-redline-directives' }))
  })
})
