import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ambientGrants, changeAmbientGrant, getAmbientGrant, reconcileAmbientSources } from '../../../apps/server/src/db/ambient.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { createVaultStore } from '../../../apps/server/src/security/vault-store.ts'
import { ambientConnectorPort, bindAmbientComposio } from '../../../apps/server/src/services/ambient-composio.ts'
import { ambientDetail, detailIdArg, supportsRecord } from '../../../apps/server/src/services/ambient-source-details.ts'
import { withinSourceWindow } from '../../../apps/server/src/services/ambient-source-types.ts'
import type { ReadWindow } from '../../../apps/server/src/services/ambient-source-types.ts'
import { ambientExtraAdapters } from '../../../apps/server/src/services/ambient-sources-extra.ts'
import { ambientAdapter } from '../../../apps/server/src/services/ambient-sources.ts'
import { syncConnectorTools } from '../../../apps/server/src/services/connector-tools.ts'
import { createBaseTools, MOCK_TOOLKITS, startComposioMock } from '../../composio-mock/src/index.ts'

const ALL_TOOLKITS = [
  'gmail',
  'slack',
  'googledrive',
  'outlook',
  ...ambientExtraAdapters.map(([slug]) => slug),
] as const

async function brokerJson(url: string, path: string, options?: RequestInit) {
  const response = await fetch(url + path, options)
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null }
}

function toInputSchema(inputParameters: Record<string, unknown>) {
  const required: string[] = []
  const properties = Object.fromEntries(Object.entries(inputParameters).map(([name, field]) => {
    const schema = (typeof field === 'object' && field !== null ? field : {}) as Record<string, unknown>
    if (typeof schema.required !== 'boolean') return [name, field]
    const { required: isRequired, ...property } = schema
    if (isRequired) required.push(name)
    return [name, property]
  }))
  return { type: 'object', properties, ...(required.length > 0 && { required }) }
}

async function withVault(work: (vault: ReturnType<typeof createVaultStore>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-composio-contract-'))
  const keys = join(dir, 'keys.json')
  try {
    await writeFile(keys, JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    await work(createVaultStore(dir, keys))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('Ambient sources <-> @hachimi/composio-mock contract alignment', () => {
  it('covers every adapter listTool, moreListTool, optionalDetailTool, and requiredWitness in mock catalog', () => {
    const catalog = createBaseTools()
    const bySlug = new Map(catalog.map((tool) => [tool.slug, tool]))
    const mockToolkitSlugs = new Set(MOCK_TOOLKITS.map((t) => t.slug))

    expect(ALL_TOOLKITS).toHaveLength(10)

    for (const toolkit of ALL_TOOLKITS) {
      expect(mockToolkitSlugs.has(toolkit as typeof MOCK_TOOLKITS[number]['slug'])).toBe(true)
      const adapter = ambientAdapter(toolkit)
      expect(adapter, `missing adapter for ${toolkit}`).toBeDefined()

      for (const slug of adapter!.listTools) {
        const def = bySlug.get(slug)
        expect(def, `missing listTool ${slug} for ${toolkit}`).toBeDefined()
        expect(def!.toolkit).toBe(toolkit)
        expect(def!.annotations?.readOnlyHint).toBe(true)
        const schema = toInputSchema(def!.input_parameters)
        expect(adapter!.supports?.(schema.properties, slug) ?? true).toBe(true)
      }

      for (const slug of adapter!.moreListTools ?? []) {
        const def = bySlug.get(slug)
        expect(def, `missing moreListTool ${slug} for ${toolkit}`).toBeDefined()
        expect(def!.toolkit).toBe(toolkit)
        expect(def!.annotations?.readOnlyHint).toBe(true)
        const schema = toInputSchema(def!.input_parameters)
        expect(adapter!.supports?.(schema.properties, slug) ?? true).toBe(true)
      }

      for (const slug of adapter!.optionalDetailTools ?? []) {
        const def = bySlug.get(slug)
        expect(def, `missing optionalDetailTool ${slug} for ${toolkit}`).toBeDefined()
        expect(def!.toolkit).toBe(toolkit)
        expect(def!.annotations?.readOnlyHint).toBe(true)
        const [stored] = syncConnectorTools([{
          name: def!.slug,
          description: def!.description,
          version: def!.version,
          annotations: def!.annotations,
          inputSchema: toInputSchema(def!.input_parameters),
          outputSchema: def!.output_parameters ? toInputSchema(def!.output_parameters) : undefined,
        }], [], (v) => v, toolkit)
        expect(stored?.classifiedAccess).toBe('read')
        expect(detailIdArg(stored!), `detailIdArg failed for ${slug}`).toBeDefined()
      }

      if (adapter!.requiredWitness) {
        const witness = bySlug.get(adapter!.requiredWitness)
        expect(witness, `missing requiredWitness ${adapter!.requiredWitness}`).toBeDefined()
        expect(witness!.toolkit).toBe(toolkit)
        expect(witness!.annotations?.readOnlyHint).toBe(true)
      }
    }
  })

  it('connects all 10 toolkits through real composio-broker, binds ambient adapters, and parses all list/more/detail outputs', () => withVault(async (vault) => {
    let clockMs = Date.parse('2026-11-20T14:00:00.000Z')
    const mock = await startComposioMock({ now: () => clockMs })
    const signal = new AbortController().signal
    const fence = () => undefined

    try {
      const reg = await brokerJson(mock.brokerUrl, '/v1/installations', { method: 'POST' })
      expect(reg.status).toBe(201)
      const headers = { authorization: `Bearer ${String(reg.body?.token)}`, 'content-type': 'application/json' }

      const window: ReadWindow = {
        after: clockMs - 24 * 3_600_000,
        until: clockMs + 60_000,
        acceptsSort: true,
      }

      for (const toolkit of ALL_TOOLKITS) {
        const adapter = ambientAdapter(toolkit)!
        const connect = await brokerJson(mock.brokerUrl, '/v1/accounts/connect', {
          method: 'POST',
          headers,
          body: JSON.stringify({ toolkit, callbackUrl: 'http://127.0.0.1:9999/mcp-oauth/callback' }),
        })
        expect(connect.status).toBe(201)
        const accountId = String(connect.body?.accountId)
        await brokerJson(mock.controlUrl, '/__mock/oauth/complete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ authorizeUrl: String(connect.body?.redirectUrl) }),
        })

        const toolsRes = await brokerJson(mock.brokerUrl, `/v1/accounts/${accountId}/tools`, { headers })
        expect(toolsRes.status).toBe(200)
        const brokerTools = toolsRes.body?.tools as Array<{
          slug: string
          description: string
          version: string
          inputSchema: Record<string, unknown>
          outputSchema: Record<string, unknown> | null
          annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
        }>

        const storedTools = syncConnectorTools(brokerTools.map((t) => ({
          name: t.slug,
          description: t.description,
          version: t.version,
          inputSchema: t.inputSchema,
          outputSchema: t.outputSchema ?? undefined,
          annotations: t.annotations,
        })), [], (v) => v, toolkit)

        const execute = async (name: string, version: string, args: unknown) => {
          const execRes = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              connectedAccountId: accountId,
              toolSlug: name,
              version,
              arguments: args,
            }),
          })
          if (execRes.status === 409) return { ok: false, preflightRejection: 'tool_version_changed' as const }
          if (execRes.status === 404) return { ok: false, preflightRejection: 'tool_not_found' as const }
          return execRes.body?.successful === true
            ? { ok: true, data: execRes.body.data }
            : { ok: false }
        }

        const binding = bindAmbientComposio({
          id: `acc_${toolkit}`,
          toolkit,
          label: adapter.displayName,
          connectedAccountId: accountId,
          tools: storedTools,
        }, execute)
        expect(binding, `bindAmbientComposio failed for ${toolkit}`).toBeDefined()

        // Run ambientConnectorPort.read on the primary bound tool
        using db = openDatabase(':memory:')
        reconcileAmbientSources(db, [binding!.source], clockMs)
        const grant = ambientGrants(db)[0]!
        changeAmbientGrant(db, grant.id, { action: 'approve', grantGeneration: grant.grantGeneration }, clockMs)
        const port = ambientConnectorPort(vault, () => [binding!], vi.fn())
        const portPage = await port.read(getAmbientGrant(db, grant.id)!, binding!.tool.name, window, signal, fence)
        expect(portPage.rows.length, `expected rows from port.read for ${toolkit}`).toBeGreaterThan(0)

        // Verify EVERY listTool and moreListTool produces parseable records within window
        const allListSlugs = [...adapter.listTools, ...(adapter.moreListTools ?? [])]
        for (const slug of allListSlugs) {
          const tool = storedTools.find((t) => t.name === slug)!
          expect(tool, `missing stored tool ${slug}`).toBeDefined()
          const args = adapter.args(window, adapter.scope, tool.inputSchema.properties ?? {}, slug)
          const res = await execute(slug, tool.version!, args)
          expect(res.ok, `execution failed for ${slug}`).toBe(true)
          const parsed = adapter.parse(res.data, window, adapter.scope, slug)
          const inWindow = parsed.records.filter((r) => withinSourceWindow(r, window))
          expect(inWindow.length, `expected >=1 in-window record from ${slug}`).toBeGreaterThan(0)

          // Verify EVERY optionalDetailTool parses cleanly for a compatible record
          if (slug === adapter.listTools[0] && (adapter.optionalDetailTools?.length ?? 0) > 0) {
            for (const detailSlug of adapter.optionalDetailTools!) {
              const detailTool = storedTools.find((t) => t.name === detailSlug)!
              expect(detailTool).toBeDefined()
              const targetRecord = inWindow.find((r) => supportsRecord(detailTool, r, adapter.scope))
              expect(targetRecord, `no compatible record for detail tool ${detailSlug}`).toBeDefined()
              const detailText = await ambientDetail(
                targetRecord!,
                detailTool as typeof detailTool & { version: string },
                adapter.scope,
                window,
                async (selected, detailArgs) => {
                  const detailRes = await execute(selected.name, selected.version, detailArgs)
                  expect(detailRes.ok, `detail execution failed for ${selected.name}`).toBe(true)
                  return detailRes.data
                },
              )
              expect(detailText, `empty detail text for ${detailSlug}`).toBeTruthy()
            }
          }
        }
      }

      // Verify virtual clock advance + incremental injectEvent is visible on subsequent read
      clockMs += 2 * 3_600_000
      mock.driver.injectEvent({
        toolkit: 'todoist',
        task: {
          id: 'contract_todo_inc',
          content: 'Follow up on incremental virtual clock event',
          description: 'Injected after advancing virtual clock',
          isCompleted: false,
          isDeleted: false,
        },
      })
      const todoAdapter = ambientAdapter('todoist')!
      const todoParsed = todoAdapter.parse({
        results: mock.world.todoistTasks.map((t) => ({
          id: t.id,
          content: t.content,
          description: t.description,
          is_completed: t.isCompleted,
          is_deleted: t.isDeleted,
          added_at: t.addedAtIso,
          updated_at: t.updatedAtIso,
        })),
      }, { after: clockMs - 60_000, until: clockMs + 60_000 }, todoAdapter.scope, 'TODOIST_GET_ALL_TASKS')
      expect(todoParsed.records.some((r) => r.id === 'contract_todo_inc' && r.recordedAt === clockMs)).toBe(true)
    } finally {
      await mock.close()
    }
  }))
})
