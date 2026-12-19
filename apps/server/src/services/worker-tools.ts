import { memoryDefinition } from './broker-memory.ts'
import { maxWorkerMcpServers } from '../acp/worker-cache-scope.ts'
import { formatMcpCapabilitySignature, toolCapabilityMap } from './broker-tools.ts'
import type { McpToolDefinition, TurnV2 } from '@hachimi/protocol'
import type { PendingDesktopTakeover } from '../db/desktop-takeover.ts'
import type { DesktopMount } from './broker-desktop.ts'
import { browserTool, discoverDesktopTools } from './broker-desktop-manifest.ts'
import type { HandbackContext } from './broker-handback.ts'
import { BrokerError } from './broker-http.ts'
import type { McpBroker, WorkerBrokerAccess } from './mcp-broker.ts'
import { recordThreadItemToolName } from './workbench-tools.ts'
import type { RecordThreadItemToolHandler, ShowCardToolHandler, WaitHandler } from './workbench-tools.ts'
import type { TurnProgress } from './turn-progress.ts'

export async function desktopManifest(bridge: DesktopMount['bridge'], lease: DesktopMount['lease'], signal: AbortSignal, required: boolean) {
  try {
    const tools = await discoverDesktopTools(bridge, signal)
    if (tools.length) return { bridge, lease, tools }
  } catch {
    signal.throwIfAborted()
  }
  if (required) throw new BrokerError(502, 'desktop_mcp_upstream_unavailable')
}

export function mountedWorkerTool(
  names: ReadonlyMap<string, ReadonlySet<string>>,
  tool: string,
  governsConnectorTool?: (serverName: string, toolName: string) => boolean,
  connectorServers?: ReadonlySet<string>,
) {
  const qualified = tool.replace(/^mcp_/u, '')
  if (/^hachimi_coord[_./:]/u.test(qualified)) return false
  let matches = 0
  for (const [server, tools] of names) {
    if (!qualified.startsWith(server)) continue
    const rest = qualified.slice(server.length)
    if (/^[_./:]/u.test(rest) && tools.has(rest.slice(1))) matches++
    const decorated = /^_[a-f0-9]{8}[_./:](.+)$/u.exec(rest)
    if (decorated?.[1] && tools.has(decorated[1])) matches++
  }
  if (governsConnectorTool && connectorServers) {
    for (const server of connectorServers) {
      if (!qualified.startsWith(server)) continue
      const rest = qualified.slice(server.length)
      if (/^[_./:]/u.test(rest) && governsConnectorTool(server, rest.slice(1))) matches++
      const decorated = /^_[a-f0-9]{8}[_./:](.+)$/u.exec(rest)
      if (decorated?.[1] && governsConnectorTool(server, decorated[1])) matches++
    }
  }
  return matches === 1
}

export function workerMcpSignature(broker: McpBroker, options: {
  connectors: WorkerBrokerAccess; desktop?: DesktopMount; workbench: readonly McpToolDefinition[]; recall: boolean; memory?: boolean; handback: boolean
}) {
  const { serverNames, capabilities } = broker.connectorCapabilities(options.connectors)
  return formatMcpCapabilitySignature({
    v: 2, serverNames, handback: options.handback,
    connectors: capabilities,
    ...(options.desktop?.tools.length ? { desktop: toolCapabilityMap(options.desktop.tools) } : {}),
    ...(options.workbench.length ? { workbench: toolCapabilityMap(options.workbench) } : {}),
    ...(options.memory && { memory: true }),
    ...(options.recall ? { recall: true } : {}),
  })
}

export function mountWorkerTools(broker: McpBroker, task: TurnV2, progress: TurnProgress, signal: AbortSignal, options: {
  connectors: WorkerBrokerAccess; desktop?: DesktopMount; workbench: readonly McpToolDefinition[]; recall: boolean; recallMode?: 'cached' | 'stateless'
  handback?: HandbackContext; onExternalCall: () => void; onTakeoverRequested?: (req: PendingDesktopTakeover) => void
  onTakeoverCleared?: () => void; onCard?: ShowCardToolHandler; onWait?: WaitHandler; onThreadItem?: RecordThreadItemToolHandler
}) {
  const { connectors, desktop, workbench, recall, handback, onExternalCall, onTakeoverRequested, onTakeoverCleared, onCard, onThreadItem } = options
  const handbackMounted = Boolean(handback && broker.handbackEnabled(task))
  const memory = broker.memoryEnabled(task)
  const signature = workerMcpSignature(broker, {
    connectors, desktop, workbench, recall, memory, handback: handbackMounted,
  })
  const mounted = broker.mount(task, connectors, progress, signal, onExternalCall)
  const servers = [...mounted.servers]
  const connectorServers = new Set(mounted.servers.map((server) => server.name))
  const names = new Map<string, ReadonlySet<string>>()
  const revokers: (() => boolean | void | Promise<boolean | void>)[] = [mounted.revoke]
  let browserServer: string | undefined
  let workbenchMount: ReturnType<McpBroker['mountWorkbench']>
  let recallMount: ReturnType<McpBroker['mountRecall']>
  let handbackMount: ReturnType<McpBroker['mountHandback']>
  let drainedState = true
  let draining: Promise<boolean> | undefined
  function add(
    mount: { server: typeof servers[number]; revoke: () => boolean | void | Promise<boolean | void> } | undefined,
    tools: readonly McpToolDefinition[],
  ) {
    if (!mount) return
    servers.push(mount.server)
    names.set(mount.server.name, new Set(tools.map(({ name }) => name)))
    revokers.push(mount.revoke)
  }
  function startRevoker(stop: () => boolean | void | Promise<boolean | void>): Promise<boolean> {
    try {
      return Promise.resolve(stop()).then((result) => result !== false, () => false)
    } catch {
      return Promise.resolve(false)
    }
  }
  function revoke(): Promise<boolean> {
    draining ??= Promise.all(revokers.map((stop) => startRevoker(stop))).then((results) => {
      const ok = results.every(Boolean)
      if (!ok) {
        drainedState = false
        process.stderr.write('Broker 工具排空超时\n')
      }
      return ok
    })
    return draining
  }
  try {
    if (servers.length > maxWorkerMcpServers) throw new BrokerError(422, 'broker_server_limit_exceeded')
    if (desktop?.tools.length) {
      const mount = broker.mountDesktop(task, { ...desktop, onTakeoverRequested, onTakeoverCleared }, progress, signal, servers.length, onExternalCall)
      browserServer = mount.server.name
      add(mount, desktop.tools)
    }
    if (workbench.length) {
      workbenchMount = broker.mountWorkbench(task, progress, signal, servers.length, onExternalCall, onCard, options.onWait, onThreadItem)
      add(workbenchMount, workbench)
    }
    if (recall) {
      recallMount = broker.mountRecall(task, progress, signal, servers.length, options.recallMode ? { mode: options.recallMode } : undefined)
      add(recallMount, [broker.recallDefinition])
    }
    if (memory) add(broker.mountMemory(task, progress, signal, onExternalCall), [memoryDefinition])
    if (handbackMounted) {
      handbackMount = broker.mountHandback(task, progress, signal, servers.length, handback)
      add(handbackMount, [broker.handbackDefinition])
    }
    if (servers.length > maxWorkerMcpServers) throw new BrokerError(422, 'broker_server_limit_exceeded')
  } catch (error) {
    void revoke().catch(() => undefined)
    throw error
  }
  return {
    servers, revoke, drained: () => drainedState, signature, browser: Boolean(browserServer),
    workbench: Boolean(workbenchMount), recall: Boolean(recallMount), handback: Boolean(handbackMount),
    readPublicUrl: workbench.some(({ name }) => name === 'read_public_url'),
    vpsUpdater: workbench.some(({ name }) => name === 'request_vps_update'),
    threadItems: workbench.some(({ name }) => name === recordThreadItemToolName),
    governs(tool: string) {
      if (tool.startsWith('mcp_') || tool.startsWith('hachimi')) {
        return mountedWorkerTool(names, tool, mounted.governsTool, connectorServers)
      }
      return Boolean(browserServer && (browserTool.test(tool) || tool === 'list_vault_logins') && names.get(browserServer)?.has(tool)
        && [...names.values()].filter((mounted) => mounted.has(tool)).length === 1)
    },
  }
}
