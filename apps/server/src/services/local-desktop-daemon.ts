import { createHash } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchDesktopDaemonProcess } from '../acp/process-launcher.ts'
import { builtinDesktopTools, type DesktopToolManifest } from './broker-desktop-manifest.ts'
import { createDesktopControlClient, type DesktopControlClient } from './desktop-control-client.ts'
import { createDesktopMcpBridge, type DesktopMcpBridge, type DesktopMcpScopeHeaders } from './desktop-mcp-bridge.ts'

const maxUnixSocketPathBytes = 96

/** Resolves the UDS path for local desktop-daemon, falling back to a short tmpdir path if sun_path would exceed macOS limits. */
export function resolveLocalDesktopSocketPath(stateDir: string, runtimeTmpDir = tmpdir()): string {
  const preferred = join(stateDir, 'daemon.sock')
  if (Buffer.byteLength(preferred, 'utf8') <= maxUnixSocketPathBytes) return preferred
  const hash = createHash('sha256').update(stateDir).digest('hex').slice(0, 12)
  const inTmpDir = join(runtimeTmpDir, `hd-${hash}`, 'd.sock')
  return Buffer.byteLength(inTmpDir, 'utf8') <= maxUnixSocketPathBytes
    ? inTmpDir
    : join('/tmp', `hd-${hash}`, 'd.sock')
}

export type LocalDesktopDaemonOptions = {
  socketPath: string
  stateDir: string
  executablePath?: string
  isolated?: boolean
  lazyBrowser?: boolean
  initialDeniedPorts?: Iterable<number>
  initialDeniedHosts?: Iterable<string>
  onReady?: () => void
}

function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export function createLocalDesktopDaemon(options: LocalDesktopDaemonOptions) {
  const mcpEndpoint = `unix://${options.socketPath}`
  const rawControl = createDesktopControlClient(mcpEndpoint)
  const rawBridge = createDesktopMcpBridge(mcpEndpoint)
  const lifecycle = new AbortController()

  let deniedPorts = new Set<number>()
  let deniedHosts = new Set<string>()
  const setDenied = (ports: Iterable<number>, hosts?: Iterable<string>) => {
    const nextPorts = new Set<number>()
    for (const port of ports) {
      if (Number.isInteger(port) && port >= 1 && port <= 65535) nextPorts.add(port)
    }
    deniedPorts = nextPorts
    if (hosts !== undefined) {
      const nextHosts = new Set<string>()
      for (const host of hosts) {
        const trimmed = host.trim().toLowerCase()
        if (trimmed) nextHosts.add(trimmed)
      }
      deniedHosts = nextHosts
    }
  }
  setDenied(options.initialDeniedPorts ?? [], options.initialDeniedHosts ?? [])

  let child: ReturnType<typeof launchDesktopDaemonProcess> | null = null
  let running = false
  let startInFlight: Promise<void> | null = null
  let closed = false

  async function waitForControlReady(
    proc: ReturnType<typeof launchDesktopDaemonProcess>,
    stderrChunks: string[],
  ): Promise<void> {
    const deadline = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(15_000)])
    let exited = false
    let exitDetail = ''
    void proc.closed.then((res) => {
      exited = true
      exitDetail = `code=${String(res.code)} signal=${String(res.signal)}`
    })

    while (!deadline.aborted) {
      if (exited) {
        throw new Error(`local_desktop_daemon_exited (${exitDetail}): ${stderrChunks.join('').trim()}`)
      }
      try {
        await rawControl.getStatus(AbortSignal.any([deadline, AbortSignal.timeout(500)]))
        return
      } catch {
        if (exited || deadline.aborted) break
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 40)
          timer.unref()
        })
      }
    }
    throw new Error(`local_desktop_daemon_start_timeout: ${stderrChunks.join('').trim()}`)
  }

  async function doStart(): Promise<void> {
    if (closed) throw new Error('local_desktop_daemon_closed')
    await mkdir(options.stateDir, { recursive: true, mode: 0o700 })

    const stderrChunks: string[] = []
    let stderrBytes = 0
    const proc = launchDesktopDaemonProcess({
      socketPath: options.socketPath,
      stateDir: options.stateDir,
      lazy: options.lazyBrowser ?? true,
      executablePath: options.executablePath,
      isolated: options.isolated,
    })
    proc.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < 4096) {
        const text = chunk.toString('utf8', 0, 4096 - stderrBytes)
        stderrChunks.push(text)
        stderrBytes += Buffer.byteLength(text)
      }
    })
    child = proc
    void proc.closed.then(() => {
      if (child === proc) {
        child = null
        running = false
      }
    })

    try {
      await waitForControlReady(proc, stderrChunks)
      await rawControl.setSecurityPolicy(
        {
          deniedPorts: [...deniedPorts],
          ...(deniedHosts.size > 0 ? { deniedHosts: [...deniedHosts] } : {}),
        },
        lifecycle.signal,
      )
      running = true
      options.onReady?.()
    } catch (error) {
      await proc.stop(1_000).catch(() => undefined)
      if (child === proc) {
        child = null
        running = false
      }
      throw error
    }
  }

  async function ensureStarted(signal?: AbortSignal): Promise<void> {
    if (closed) throw new Error('local_desktop_daemon_closed')
    if (running && child) return
    if (!startInFlight) {
      startInFlight = doStart().finally(() => {
        startInFlight = null
      })
    }
    await untilAborted(startInFlight, signal)
  }

  async function updateDeniedPorts(ports: Iterable<number>, hosts?: Iterable<string>): Promise<void> {
    setDenied(ports, hosts)
    if (running && child && !closed) {
      await rawControl.setSecurityPolicy({
        deniedPorts: [...deniedPorts],
        ...(deniedHosts.size > 0 ? { deniedHosts: [...deniedHosts] } : {}),
      }).catch(() => undefined)
    }
  }

  const bridge: DesktopMcpBridge & { staticTools: DesktopToolManifest } = {
    staticTools: builtinDesktopTools(),
    async openSession(parent: AbortSignal, scope?: DesktopMcpScopeHeaders) {
      await ensureStarted(parent)
      return rawBridge.openSession(parent, scope)
    },
  }

  const control: DesktopControlClient = {
    origin: rawControl.origin,
    getStatus: async (signal) => {
      await ensureStarted(signal)
      return rawControl.getStatus(signal)
    },
    getViews: (signal) => rawControl.getViews(signal),
    reconcile: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.reconcile(params, signal)
    },
    fence: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.fence(params, signal)
    },
    focus: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.focus(params, signal)
    },
    viewFocus: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.viewFocus(params, signal)
    },
    unfence: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.unfence(params, signal)
    },
    activateScope: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.activateScope(params, signal)
    },
    revokeScope: (params, signal) => rawControl.revokeScope(params, signal),
    vaultInspect: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.vaultInspect(params, signal)
    },
    verifyTakeoverState: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.verifyTakeoverState(params, signal)
    },
    vaultFill: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.vaultFill(params, signal)
    },
    setSecurityPolicy: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.setSecurityPolicy(params, signal)
    },
    dispatchInput: async (params, signal) => {
      await ensureStarted(signal)
      return rawControl.dispatchInput(params, signal)
    },
    subscribeScreencast: (params, signal, onEvent) => {
      const localAbort = new AbortController()
      const combined = AbortSignal.any([signal, localAbort.signal])
      let stopInner: (() => void) | undefined
      void ensureStarted(combined).then(
        () => {
          if (combined.aborted) return
          stopInner = rawControl.subscribeScreencast(params, combined, onEvent)
        },
        (error: unknown) => {
          if (combined.aborted) return
          onEvent({
            type: 'error',
            code: 'local_desktop_daemon_unavailable',
            message: error instanceof Error ? error.message : 'Local desktop daemon unavailable',
          })
        },
      )
      return () => {
        localAbort.abort()
        stopInner?.()
      }
    },
    subscribeEvents: (signal, onEvent) => rawControl.subscribeEvents(signal, onEvent),
  }

  async function close(): Promise<void> {
    if (closed) return
    closed = true
    lifecycle.abort()
    if (startInFlight) {
      await startInFlight.catch(() => undefined)
    }
    const active = child
    child = null
    running = false
    if (active) {
      await active.stop(3_000).catch(() => undefined)
    }
    await rm(options.socketPath, { force: true }).catch(() => undefined)
  }

  return {
    socketPath: options.socketPath,
    stateDir: options.stateDir,
    mcpEndpoint,
    bridge,
    control,
    ensureStarted,
    updateDeniedPorts,
    isRunning: () => running && Boolean(child),
    getDeniedPorts: () => new Set(deniedPorts),
    getDeniedHosts: () => new Set(deniedHosts),
    close,
  }
}

export type LocalDesktopDaemon = ReturnType<typeof createLocalDesktopDaemon>
