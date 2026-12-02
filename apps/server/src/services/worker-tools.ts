import { formatMcpCapabilitySignature, toolCapabilityMap } from './broker-tools.ts'
import type { McpToolDefinition, TurnV2 } from '@hachimi/protocol'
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

function qualifiedTool(name: string) {
  return /^(?:mcp_)?(hachimi(?:_[1-9]\d*)?)(?:_[a-f0-9]{8})?[_./:]([A-Za-z0-9_-]+)$/u.exec(name)
}

export function mountWorkerTools(broker: McpBroker, task: TurnV2, progress: TurnProgress, signal: AbortSignal, options: {
  connectors: WorkerBrokerAccess; desktop?: DesktopMount; workbench: readonly McpToolDefinition[]; recall: boolean
  handback?: HandbackContext; onExternalCall: () => void; message: string; preferredTools?: ReadonlySet<string>
}) {
  const { connectors, desktop, workbench, recall, handback, onExternalCall, message, preferredTools } = options
  const handbackMounted = Boolean(handback && broker.handbackEnabled(task))
  const extras = [recall ? [broker.recallDefinition] : [], workbench, desktop?.tools ?? []]
  const mounted = broker.mount(task, connectors, progress, signal, extras, onExternalCall, message, preferredTools, handbackMounted ? 1 : 0)
  const [recallNames, workbenchNames, desktopNames] = mounted.extraTools
  const servers = [...mounted.servers]
  const names = new Map(servers.map((server, index) => [server.name, new Set(mounted.connectorTools[index])]))
  const revokers: (() => void | Promise<void>)[] = [mounted.revoke]
  const signature = formatMcpCapabilitySignature({
    v: 1,
    connectors: mounted.capabilities,
    ...(desktop?.tools.length ? { desktop: toolCapabilityMap(desktop.tools) } : {}),
    ...(workbench.length ? { workbench: toolCapabilityMap(workbench) } : {}),
    ...(recall ? { recall: true } : {}),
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
      const mount = broker.mountDesktop(task, { ...desktop, tools }, progress, signal, servers.length, onExternalCall)
      browserServer = mount.server.name
      add(mount, tools)
    }
    if (workbenchNames?.size) add(broker.mountWorkbench(task, progress, signal, servers.length, onExternalCall, workbenchNames),
      workbench.filter(({ name }) => workbenchNames.has(name)))
    if (recallNames?.size) add(broker.mountRecall(task, progress, signal, servers.length), [broker.recallDefinition])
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
    omittedTools: mounted.omittedCount > 0 ? { count: mounted.omittedCount, toolkits: mounted.omittedToolkits } : undefined,
    governs(tool: string) {
      const qualified = qualifiedTool(tool)
      if (qualified?.[1] && qualified[2]) return names.get(qualified[1])?.has(qualified[2]) ?? false
      return Boolean(browserServer && (browserTool.test(tool) || tool === 'list_vault_logins') && names.get(browserServer)?.has(tool))
    },
  }
}
