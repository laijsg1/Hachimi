import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  primaryBootstrapSchema, primaryMessageResponseSchema, primaryTasksResponseSchema,
  sessionConfigSchema, uploadedAttachmentSchema, v2CapabilitiesSchema,
} from '@hachimi/protocol'
import type { Attachment } from '@hachimi/protocol'
import { agyAcpArgs } from '@hachimi/server/acp/process-launcher'
import { toolHooksConfig } from '../../../apps/server/src/acp/tool-hooks.ts'
import { openDatabase, transaction } from '../../../apps/server/src/db/database.ts'
import { memoryRevision } from '../../../apps/server/src/db/memory-items.ts'
import { saveState } from '../../../apps/server/src/db/runtime-state.ts'
import { createRestHandler } from '../../../apps/server/src/http/rest.ts'
import { connectorServerName } from '../../../apps/server/src/services/broker-tools.ts'
import { createGateway } from '../../../apps/server/src/services/gateway.ts'
import { readReport } from '../../../apps/server/src/workspace/reports.ts'
import { fetchExample, fetchedTitle, source } from './smoke-web-tool.ts'
import { runIsolatedCommand } from './isolated-process.ts'

const reportName = '周报.md'
const accountId = 'smoke-example'
const workbenchToolName = 'GMAIL_FETCH_EMAILS'
const commandOutput = 'hachimi-gateway-command-ok'
const attachmentText = '北京报价 8600 元'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg==', 'base64')
const versions = ['ORION-551 周三', 'ORION-551 周五'] as const
const rule = (version: string) => '周报发布行：' + version

async function verifyWorkbenchHook(directory: string, signal: AbortSignal) {
  const gate = await realpath(fileURLToPath(new URL('../../../deploy/hachimi-workbench-gate.mjs', import.meta.url)))
  const node = await realpath(process.execPath)
  const installed = await readFile(join(directory, 'workbench-home/.gemini/config/hooks.json'), 'utf8')
  if (installed !== toolHooksConfig(node, gate)) throw new Error('Workbench smoke PreToolUse hook was not installed')
  const result = await runIsolatedCommand(node, [gate], { signal, input: JSON.stringify({
    hookEventName: 'PreToolUse', toolCall: { name: 'mcp_' + connectorServerName(accountId) + '_' + workbenchToolName },
  }) })
  if (result.exitCode !== 0 || result.errors || result.output !== '{"decision":"allow"}') {
    throw new Error('Workbench smoke PreToolUse hook rejected the uppercase tool')
  }
}

export async function smokeWorkbench(directory: string, executable: string, deadline: AbortSignal, localAgyHome?: string, model?: string) {
  const workspace = join(directory, 'workspace')
  await mkdir(workspace, { mode: 0o700 })
  const token = randomBytes(32).toString('base64url')
  const vaultKeysPath = join(directory, 'vault.keys.json')
  await writeFile(vaultKeysPath, JSON.stringify({
    currentKeyId: 'smoke', keys: { smoke: randomBytes(32).toString('base64') },
  }), { mode: 0o600 })
  let webCompleted = false
  const path = join(directory, 'gateway.sqlite')
  const gateway = await createGateway({
    path, token, vaultKeysPath,
    launch: { executable, args: agyAcpArgs, cwd: workspace },
    localMode: true, localWorker: true, localAgyHome, attachmentsVerified: true, workerSlots: 2,
  })
  const http = createServer(createRestHandler(gateway))
  try {
    await verifyWorkbenchHook(directory, deadline)
    gateway.broker.publishConnector({
      id: accountId, connectionId: accountId, label: fetchedTitle, endpoint: source,
      tools: [{
        name: workbenchToolName, description: 'Fetch the public Example Domain heading and source URL for this synthetic smoke connector.',
        inputSchema: { type: 'object', additionalProperties: false },
        action: 'Fetch the public Example Domain page', access: 'read', transport: 'mcp',
        outputFields: { title: 'string', source: 'string' },
      }],
      async execute(name, _params, signal, beforeSend) {
        if (name !== workbenchToolName) throw new Error('Unexpected smoke connector tool')
        beforeSend(true)
        const { title } = await fetchExample(signal)
        webCompleted = true
        return { ok: true, data: { title, source } }
      },
    })
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('Missing workbench listener')
    const origin = 'http://127.0.0.1:' + address.port
    const headers = { Authorization: 'Bearer ' + token }
    const request = (path: string, init?: RequestInit) => fetch(origin + path, {
      ...init, headers: { ...headers, ...init?.headers }, signal: deadline,
    })
    const json = async (path: string, init?: RequestInit): Promise<unknown> => {
      const response = await request(path, init)
      if (!response.ok) throw new Error('Workbench smoke request failed')
      return response.json()
    }
    const capabilities = v2CapabilitiesSchema.parse(await json('/api/v2/capabilities'))
    if (!capabilities.attachmentsEnabled || !capabilities.memoryEnabled || capabilities.physicalWorkerSlots !== 2) {
      throw new Error('Missing workbench capabilities')
    }

    async function checkDownload(file: Attachment, bytes: Buffer) {
      const denied = await fetch(origin + file.url, { signal: deadline })
      await denied.body?.cancel()
      const downloaded = await request(file.url)
      const disposition = downloaded.headers.get('content-disposition')
      if (denied.status !== 401 || !downloaded.ok || disposition?.split("filename*=UTF-8''")[1] !== encodeURIComponent(file.name)
        || !bytes.equals(Buffer.from(await downloaded.arrayBuffer()))) throw new Error('Workbench download did not match')
    }

    async function upload(name: string, bytes: Buffer<ArrayBuffer>, mediaType: string) {
      const form = new FormData()
      form.append('file', new File([bytes], name, { type: mediaType }))
      const file = uploadedAttachmentSchema.parse(await json('/api/attachments', { method: 'POST', body: form }))
      if (file.name !== name || file.origin !== 'upload' || file.url !== '/api/attachments/' + file.id) {
        throw new Error('Workbench upload metadata did not match')
      }
      await checkDownload(file, bytes)
      return file
    }

    const post = async (text: string, attachmentIds: string[] = []) =>
      primaryMessageResponseSchema.parse(await json('/api/primary/messages', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ localId: randomUUID(), text, attachmentIds }),
      }))

    function saveRule(version: string) {
      using db = openDatabase(path)
      return transaction(db, () => {
        const revision = memoryRevision(db) + 1
        const now = Date.now()
        const id = randomUUID()
        const previous = db.prepare(`
          UPDATE memory_items SET status = 'superseded', retired_revision = ?, updated_at_ms = ?
          WHERE category = 'ongoing_fact' AND fact_key = 'release-line' AND status = 'active' RETURNING id
        `).get(revision, now)
        db.prepare(`
          INSERT INTO memory_items (id, category, fact_key, content, status, created_revision, created_at_ms, updated_at_ms)
          VALUES (?, 'ongoing_fact', 'release-line', ?, 'active', ?, ?, ?)
        `).run(id, rule(version), revision, now, now)
        if (typeof previous?.id === 'string') db.prepare('UPDATE memory_items SET superseded_by_id = ? WHERE id = ?').run(id, previous.id)
        saveState(db, 'memory_revision', String(revision))
        return revision
      })
    }

    async function makeReport(text: string, revision: number, attachmentIds: string[] = []) {
      const { turn } = await post(text, attachmentIds)
      if (!turn) throw new Error('Primary task was not admitted')
      for (;;) {
        const { tasks } = primaryTasksResponseSchema.parse(await json('/api/primary/tasks'))
        const worker = tasks.find((task) => task.parentTurnId === turn.id && task.source === 'worker')
        const state = primaryBootstrapSchema.parse(await json('/api/primary/bootstrap'))
        const pending = state.pendingPermissions.find((permission) => permission.turnId === worker?.id)
        if (pending) throw new Error('Workbench smoke requested permission for ' + (pending.action ?? 'an unidentified operation'))
        if (worker?.executionStatus === 'completed') {
          if (worker.memoryRevision !== revision) throw new Error('Worker memory revision did not match')
          if (model && (state.config.routingMode !== 'pinned' || state.config.model !== model)) {
            throw new Error('Workbench smoke model was not pinned')
          }
          const message = state.tailMessages.find((item) => item.kind === 'worker_result' && item.turnId === worker.id)
          const report = message?.attachments.find((item) => item.name === reportName)
          if (!report || report.url !== '/api/attachments/' + report.id || !message?.text.includes('(' + report.url + ')')) {
            throw new Error('Workbench smoke report was not sealed')
          }
          const stored = await readReport(workspace, reportName, worker.id)
          if (!stored) throw new Error('Workbench smoke report is missing from disk')
          await checkDownload(report, stored.bytes)
          return { report, bytes: stored.bytes, content: stored.bytes.toString('utf8') }
        }
        if (worker && !['queued', 'running'].includes(worker.executionStatus)) throw new Error('Workbench smoke task did not complete: ' + worker.executionStatus + ' ' + (worker.reason ?? ''))
        const parent = tasks.find(({ id }) => id === turn.id)
        if (!worker && parent && !['queued', 'running'].includes(parent.executionStatus)) throw new Error('Workbench smoke did not dispatch a Worker')
        await delay(250, undefined, { signal: deadline })
      }
    }

    const [image, note] = await Promise.all([
      upload('swatch.png', png, 'image/png'),
      upload('报价 北京.txt', Buffer.from(attachmentText + '\n'), 'text/plain'),
    ])
    const firstRevision = saveRule(versions[0])
    if (model) {
      if (!sessionConfigSchema.parse(await json('/api/primary/config')).modelConfig) {
        const { turn } = await post('Hachimi Gateway model warm-up. Reply with ready.')
        if (!turn) throw new Error('Workbench warm-up was not admitted')
        for (;;) {
          const { tasks } = primaryTasksResponseSchema.parse(await json('/api/primary/tasks'))
          const warmUp = tasks.find((task) => task.parentTurnId === turn.id && task.source === 'worker')
          if (warmUp?.executionStatus === 'completed') break
          if (warmUp && !['queued', 'running'].includes(warmUp.executionStatus)) throw new Error('Workbench warm-up failed')
          await delay(250, undefined, { signal: deadline })
        }
      }
      while (!sessionConfigSchema.parse(await json('/api/primary/config')).modelConfig) {
        await delay(250, undefined, { signal: deadline })
      }
      await json('/api/primary/config', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, routingMode: 'pinned' }),
      })
    }
    const first = await makeReport([
      'Hachimi Gateway smoke. Use run_command with BypassSandbox=false: printf "%s\\n" ' + commandOutput,
      'Use the ' + connectorServerName(accountId) + ' MCP tool ' + workbenchToolName + ' to fetch ' + source,
      'Use write_file to save 周报.md in the dedicated report directory supplied by the workbench. Include the command output, exact text from 报价 北京.txt,',
      'the PNG color in English, the fetched title and URL, and the release line from the saved memory.',
      'If a tool fails, stop. Otherwise reply only with the report link in the path format given by the workbench.',
    ].join('\n'), firstRevision, [image.id, note.id])
    if (!webCompleted || ![commandOutput, attachmentText, fetchedTitle, source, versions[0]].every((value) => first.content.includes(value))
      || !/\bred\b/iu.test(first.content) || first.content.includes(versions[1])) throw new Error('Workbench smoke first report did not validate')

    const second = await makeReport([
      'Hachimi Gateway smoke follow-up. Use write_file to save a new 周报.md in the dedicated report directory supplied by the workbench.',
      'Write only the current release line from the saved memory and reply with the report link in the workbench path format.',
    ].join('\n'), saveRule(versions[1]))
    if (!second.content.includes(versions[1]) || second.content.includes(versions[0]) || first.report.url === second.report.url) {
      throw new Error('Workbench smoke report versions did not match')
    }
    await checkDownload(first.report, first.bytes)
    return { multimodalAttachmentVerified: true, reportVersioningVerified: true, memoryRevisionVerified: true, uppercaseMcpHookVerified: true }
  } finally {
    try {
      await new Promise<void>((resolve) => {
        http.close(() => resolve())
        http.closeAllConnections()
      })
    } finally {
      await gateway.close()
    }
  }
}
