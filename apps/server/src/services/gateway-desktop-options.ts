import { desktopTarget } from './desktop-lease.ts'
import { defaultDesktopMcpUrl, desktopMcpTarget } from './desktop-mcp-bridge.ts'

export type GatewayDesktopOptions = {
  desktop?: ReturnType<typeof desktopTarget>
  desktopVerified?: boolean
  desktopMcpUrl?: string
  desktopWorkerSocket?: string
  localDesktop?: boolean
  localDesktopExecutable?: string
}

export function desktopOptions(env: NodeJS.ProcessEnv, enabled: (value: string) => boolean): GatewayDesktopOptions {
  const desktopVerified = enabled(env.HACHIMI_WORKBENCH_DESKTOP_VERIFIED ?? 'false')
  const socket = env.HACHIMI_WORKBENCH_DESKTOP_EXECUTOR_SOCKET
  const desktopWorkerSocket = desktopVerified && socket !== env.HACHIMI_EXECUTOR_SOCKET
    && socket !== env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET ? socket : undefined
  if (env.HACHIMI_LOCAL_MODE === '1' && env.HACHIMI_VNC_TARGET === undefined && env.HACHIMI_DESKTOP_MCP_URL === undefined) {
    const desktopEnabled = enabled(env.HACHIMI_DESKTOP_ENABLED ?? 'false')
    const localDesktop = env.HACHIMI_DESKTOP_ENABLED === 'false' ? false : (desktopEnabled ? true : undefined)
    return {
      desktop: undefined,
      desktopVerified,
      desktopMcpUrl: undefined,
      desktopWorkerSocket,
      ...(localDesktop !== undefined ? { localDesktop } : {}),
    }
  }
  const desktop = enabled(env.HACHIMI_DESKTOP_ENABLED ?? 'false') ? desktopTarget(env.HACHIMI_VNC_TARGET ?? '127.0.0.1:5901') : undefined
  return {
    desktop, desktopVerified,
    desktopMcpUrl: desktop && desktopVerified ? desktopMcpTarget(env.HACHIMI_DESKTOP_MCP_URL ?? defaultDesktopMcpUrl) : undefined,
    desktopWorkerSocket,
  }
}
