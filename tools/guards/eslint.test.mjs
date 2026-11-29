import { ESLint } from 'eslint'
import { beforeAll, describe, expect, it } from 'vitest'

const eslint = new ESLint()
const product = 'apps/web/src/product/probe.tsx'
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
