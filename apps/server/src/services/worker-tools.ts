import { memoryDefinition } from './broker-memory.ts'
import { formatMcpCapabilitySignature, toolCapabilityMap } from './broker-tools.ts'
import type { McpToolDefinition, TurnV2 } from '@hachimi/protocol'
import type { PendingDesktopTakeover } from '../db/desktop-takeover.ts'
import type { DesktopMount } from './broker-desktop.ts'
import { browserTool, discoverDesktopTools } from './broker-desktop-manifest.ts'
import type { HandbackContext } from './broker-handback.ts'
import { BrokerError } from './broker-http.ts'
import type { McpBroker, WorkerBrokerAccess } from './mcp-broker.ts'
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

export function mountedWorkerTool(names: ReadonlyMap<string, ReadonlySet<string>>, tool: string) {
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
  connectors: WorkerBrokerAccess; desktop?: DesktopMount; workbench: readonly McpToolDefinition[]; recall: boolean
  handback?: HandbackContext; onExternalCall: () => void; onTakeoverRequested?: (req: PendingDesktopTakeover) => void
  onTakeoverCleared?: () => void; message: string; preferredTools?: ReadonlySet<string>
}) {
  const { connectors, desktop, workbench, recall, handback, onExternalCall, onTakeoverRequested, onTakeoverCleared, message, preferredTools } = options
  const handbackMounted = Boolean(handback && broker.handbackEnabled(task))
  const memory = broker.memoryEnabled(task)
  const extras = [handbackMounted ? [broker.handbackDefinition] : [], memory ? [memoryDefinition] : [], recall ? [broker.recallDefinition] : [], workbench, desktop?.tools ?? []]
  const mounted = broker.mount(task, connectors, progress, signal, extras, onExternalCall, message, preferredTools, 0)
  const [, , recallNames, workbenchNames, desktopNames] = mounted.extraTools
  const servers = [...mounted.servers]
  const names = new Map(servers.map((server, index) => [server.name, new Set(mounted.connectorTools[index])]))
  const revokers: (() => void | Promise<void>)[] = [mounted.revoke]
  const signature = workerMcpSignature(broker, {
    connectors, desktop, workbench, recall, memory, handback: handbackMounted,
  })
  let browserServer: string | undefined
  let handbackMount: ReturnType<McpBroker['mountHandback']>
  let draining: Promise<void> | undefined
  function add(mount: { server: typeof servers[number]; revoke: () => void | Promise<void> } | undefined, tools: readonly McpToolDefinition[]) {
    if (!mount) return
    servers.push(mount.server)
    names.set(mount.server.name, new Set(tools.map(({ name }) => name)))
    revokers.push(mount.revoke)
  }
  async function revoke() {
    draining ??= Promise.all(revokers.map((stop) => stop())).then(() => undefined)
    await draining
  }
  try {
    if (desktop && desktopNames?.size) {
      const tools = desktop.tools.filter(({ name }) => desktopNames.has(name))
      const mount = broker.mountDesktop(task, { ...desktop, tools, onTakeoverRequested, onTakeoverCleared }, progress, signal, servers.length, onExternalCall)
      browserServer = mount.server.name
      add(mount, tools)
    }
    if (workbenchNames?.size) add(broker.mountWorkbench(task, progress, signal, servers.length, onExternalCall, workbenchNames),
      workbench.filter(({ name }) => workbenchNames.has(name)))
    if (recallNames?.size) add(broker.mountRecall(task, progress, signal, servers.length), [broker.recallDefinition])
    if (memory) add(broker.mountMemory(task, progress, signal, onExternalCall), [memoryDefinition])
    if (handbackMounted) {
      handbackMount = broker.mountHandback(task, progress, signal, servers.length, handback)
      add(handbackMount, [broker.handbackDefinition])
    }
  } catch (error) {
    void revoke().catch(() => undefined)
    throw error
  }
  return {
    servers, revoke, signature, browser: Boolean(browserServer),
    workbench: Boolean(workbenchNames?.size), recall: Boolean(recallNames?.size), handback: Boolean(handbackMount),
    readPublicUrl: Boolean(workbenchNames?.has('read_public_url')),
    vpsUpdater: Boolean(workbenchNames?.has('request_vps_update')),
    omittedTools: mounted.omittedCount > 0 ? { count: mounted.omittedCount, toolkits: mounted.omittedToolkits, discovery: mounted.discovery } : undefined,
    governs(tool: string) {
      if (tool.startsWith('mcp_') || tool.startsWith('hachimi')) return mountedWorkerTool(names, tool)
      return Boolean(browserServer && (browserTool.test(tool) || tool === 'list_vault_logins') && names.get(browserServer)?.has(tool)
        && [...names.values()].filter((mounted) => mounted.has(tool)).length === 1)
    },
  }
}
