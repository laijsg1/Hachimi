import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { primaryBootstrapSchema, primaryMessageResponseSchema, primaryTasksResponseSchema, uploadedAttachmentSchema, v2CapabilitiesSchema } from '@hachimi/protocol'
import { agyAcpArgs } from '@hachimi/server/acp/process-launcher'
import { createRestHandler } from '../../../apps/server/src/http/rest.ts'
import { createGateway } from '../../../apps/server/src/services/gateway.ts'
import { readReport } from '../../../apps/server/src/workspace/reports.ts'
import { fetchExample, fetchedTitle, source, toolName } from './smoke-web-tool.ts'

const reportName = 'gateway-smoke.md'
const accountId = 'smoke-example'
const commandOutput = 'hachimi-gateway-command-ok'
const attachmentText = 'hachimi-gateway-attachment-ok'

export async function smokeWorkbench(directory: string, executable: string, localAgyHome?: string, model?: string) {
  const workspace = join(directory, 'workspace')
  await mkdir(workspace, { mode: 0o700 })
  const token = randomBytes(32).toString('base64url')
  const vaultKeysPath = join(directory, 'vault.keys.json')
  await writeFile(vaultKeysPath, JSON.stringify({
    currentKeyId: 'smoke', keys: { smoke: randomBytes(32).toString('base64') },
  }), { mode: 0o600 })
  let webCompleted = false
  const gateway = await createGateway({
    path: join(directory, 'gateway.sqlite'), token, vaultKeysPath,
    launch: { executable, args: agyAcpArgs, cwd: workspace, defaultModel: model },
    localMode: true, localWorker: true, localAgyHome, attachmentsVerified: true, workerSlots: 2,
  })
  const http = createServer(createRestHandler(gateway))
  try {
    gateway.broker.publishConnector({
      id: accountId, connectionId: accountId, label: fetchedTitle, endpoint: source,
      tools: [{
        name: toolName, description: 'Fetch the public Example Domain heading and source URL.',
        inputSchema: { type: 'object', additionalProperties: false },
        action: 'Fetch the public Example Domain page', access: 'read', transport: 'mcp',
        outputFields: { title: 'string', source: 'string' },
      }],
      async execute(_name, _params, signal, beforeSend) {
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
    const deadline = AbortSignal.timeout(60_000)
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
    if (!capabilities.attachmentsEnabled || capabilities.physicalWorkerSlots !== 2) throw new Error('Missing workbench capabilities')
    const form = new FormData()
    form.append('file', new File([attachmentText + '\n'], 'gateway-input.txt', { type: 'text/plain' }))
    const attachment = uploadedAttachmentSchema.parse(await json('/api/attachments', { method: 'POST', body: form }))
    const text = [
      'Hachimi Gateway smoke. Complete each step before replying.',
      'Use run_command with BypassSandbox=false to run exactly: printf "%s\\n" ' + commandOutput,
      'Use the MCP tool ' + toolName + ' from the hachimi server to fetch ' + source,
      'Use write_file to save ' + reportName + ' in your current working directory. Include the command output,',
      'the exact contents of the text attachment gateway-input.txt, the fetched page title, and its source URL.',
      'If a tool fails, stop without writing a report. Reply with the report link using the path format provided by the workbench.',
    ].join('\n')
    const { turn } = primaryMessageResponseSchema.parse(await json('/api/primary/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: randomUUID(), text, attachmentIds: [attachment.id] }),
    }))
    if (!turn) throw new Error('Primary task was not admitted')

    for (;;) {
      const { tasks } = primaryTasksResponseSchema.parse(await json('/api/primary/tasks'))
      const worker = tasks.find((task) => task.parentTurnId === turn.id && task.source === 'worker')
      const state = primaryBootstrapSchema.parse(await json('/api/primary/bootstrap'))
      if (state.pendingPermissions.some((permission) => permission.turnId === worker?.id)) {
        throw new Error('Workbench smoke requested permission')
      }
      if (worker?.executionStatus === 'completed') {
        if (model && state.config.modelConfig?.currentValue !== model) throw new Error('Workbench smoke model was not negotiated')
        const message = state.tailMessages.find((item) => item.kind === 'worker_result' && item.turnId === worker.id)
        const report = message?.attachments.find((item) => item.name === reportName)
        if (!report || report.url !== '/api/attachments/' + report.id || !message?.text.includes('(' + report.url + ')')) {
          throw new Error('Workbench smoke report was not sealed')
        }
        const stored = await readReport(workspace, reportName, worker.id)
        if (!stored) throw new Error('Workbench smoke report is missing from disk')
        const downloaded = await request(report.url)
        if (!downloaded.ok || !stored.bytes.equals(Buffer.from(await downloaded.arrayBuffer()))) throw new Error('Sealed report download did not match')
        const content = stored.bytes.toString('utf8')
        if (!webCompleted || ![commandOutput, attachmentText, fetchedTitle, source].every((value) => content.includes(value))) {
          throw new Error('Workbench smoke report did not validate')
        }
        return
      }
      if (worker && !['queued', 'running'].includes(worker.executionStatus)) throw new Error('Workbench smoke task did not complete')
      await delay(250, undefined, { signal: deadline })
    }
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
