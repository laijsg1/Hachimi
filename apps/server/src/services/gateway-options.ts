import { readFileSync } from 'node:fs'
import { ambientHoursFromEnvironment } from './gateway-ambient.ts'
import type { GatewayAmbientOptions } from './gateway-ambient.ts'
import { defaultScopedBrokerPort } from '../acp/scoped-executor.ts'
import { agyAcpArgs } from '../acp/process-launcher.ts'
import type { LaunchOptions } from '../acp/process-launcher.ts'
import type { PromptObserver } from '../acp/prompt-observer.ts'
import type { FailureDiagnosticObserver, MemoryPipelineObserver, RecallObserver } from '../observability-types.ts'
import { heartbeatFromEnvironment } from '../proactive/heartbeat-config.ts'
import type { HeartbeatOptions } from '../proactive/heartbeat.ts'
import { resolvePushConfig } from '../push/apns-config.ts'
import type { ApnsClient } from '../push/apns.ts'
import { desktopOptions } from './gateway-desktop-options.ts'
import type { GatewayDesktopOptions } from './gateway-desktop-options.ts'
import { agyAuthOptions } from './agy-auth.ts'
import type { AgyAuthOptions } from './agy-auth.ts'
import type { RouterIntentVerifier } from './router-intent-guard.ts'
import type { RouterModel } from './router-channel.ts'
import type { RouterCoordServer } from './router-coord-server.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import type { OutboundWs } from '../security/outbound-ws.ts'
import { gatewayAppsOptions } from './gateway-apps.ts'
import type { GatewayAppsOptions } from './gateway-apps.ts'
import type { WorkerBrokerAccess } from './mcp-broker.ts'
import type { TurnV2 } from '@hachimi/protocol'
import { createOutboundHttp } from '../security/outbound-http.ts'
import { defaultRouterReserveMiB } from './memory-budget.ts'
import type { MemorySample } from './memory-budget.ts'
import type { RouterPlatform } from './gateway-router.ts'

export type GatewayOptions = GatewayDesktopOptions & GatewayAppsOptions & {
  path: string
  token: string
  launch: LaunchOptions
  gateDir?: string
  permissionLifetimeMs?: number
  routinePermissionLifetimeMs?: number
  apns?: ApnsClient
  apnsKeyPath?: string
  pushDisabled?: boolean
  pushRelayUrl?: string
  pushRelayRegistrationToken?: string
  outbox?: { now?: () => number }
  now?: () => number
  ambient?: GatewayAmbientOptions
  heartbeat?: HeartbeatOptions
  resetHeartbeat?: boolean
  remindersEnabled?: boolean
  interactiveEnabled?: boolean
  dataDir?: string
  attachmentsVerified?: boolean
  workerSocket?: string
  routerSocket?: string
  workerSlots?: number
  workerSessionCache?: { idleMs?: number; contextTokens?: number; autoCompactIdleMs?: number; autoCompactThresholdTokens?: number; autoCompactTimeoutMs?: number }
  isolated?: boolean
  routerEnabled?: boolean
  routerVerified?: boolean
  routerFingerprint?: string
  routerAcpSocket?: string
  routerCoordPort?: number
  routerReservedPorts?: number[]
  routerModelPreference?: string
  routerThoughtPreference?: string
  routerDiagnostics?: Pick<RouterPlatform, 'observe' | 'onNegotiated' | 'observePrompt' | 'onTiming'>
  workerDiagnostics?: { observePrompt?: PromptObserver }
  recallObserver?: RecallObserver
  failureObserver?: FailureDiagnosticObserver
  memoryPipelineObserver?: MemoryPipelineObserver
  semanticNow?: () => number
  semanticTimeZone?: string
  routerModel?: RouterModel
  routerCoord?: RouterCoordServer
  routerCoordinationDisabled?: boolean
  routerIntentVerifier?: RouterIntentVerifier
  routerDeadlineMs?: number
  routerResidentReserveMiB?: number
  routerSessionCache?: { idleMs?: number; compactTimeoutMs?: number; compactThresholdTokens?: number; compactInstructions?: string }
  memoryProbe?: () => MemorySample
  uploadQuota?: number
  vaultKeysPath?: string
  vaultOpsToken?: string
  brokerPort?: number
  outbound?: OutboundHttp
  outboundWs?: OutboundWs
  sttBrokerUrl?: string
  sttBrokerRegistrationToken?: string
  voiceTestOrigins?: { openaiWsOrigin?: string; geminiWsOrigin?: string }
  workerBrokerAccess?: (task: TurnV2) => WorkerBrokerAccess
  projectRoots?: string
  projectVerified?: boolean
  projectRuntime?: string
  projectRuntimeWrites?: readonly string[]
  projectSocket?: string
  gatewayPort?: number
  localMode?: boolean
  localWorker?: boolean
  localAgyHome?: string
  publicOrigin?: string
  bindHost?: string
  opsPort?: number
  updaterSocket?: string
  agyAuth?: AgyAuthOptions
}

export function gatewayOptions(env: NodeJS.ProcessEnv): GatewayOptions {
  const fakeAgy = env.FAKE_AGY_SCENARIO && env.FAKE_AGY_DUMP && env.FAKE_AGY_GATE_DIR
    ? { scenarioPath: env.FAKE_AGY_SCENARIO, dumpPath: env.FAKE_AGY_DUMP, gateDir: env.FAKE_AGY_GATE_DIR, toolBudget: env.FAKE_AGY_TOOL_BUDGET, lazyMcp: env.FAKE_AGY_LAZY_MCP, wireLog: env.FAKE_AGY_WIRE_LOG }
    : undefined
  const isolated = env.HACHIMI_ISOLATED === '1' || fakeAgy !== undefined
  const workspace = env.HACHIMI_WORKSPACE ?? process.cwd()
  const localMode = env.HACHIMI_LOCAL_MODE === '1'
  const localWorker = localMode && Boolean(env.HACHIMI_AGY) && !env.HACHIMI_EXECUTOR_SOCKET && !env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET
  const bindHost = env.HACHIMI_BIND_HOST ?? '127.0.0.1'
  if (bindHost !== '127.0.0.1' && !(bindHost === '0.0.0.0' && localMode && env.HACHIMI_ALLOW_LAN === '1')) {
    throw new Error('HACHIMI_BIND_HOST 无效')
  }
  const opsPort = env.HACHIMI_OPS_PORT === undefined ? undefined : Number(env.HACHIMI_OPS_PORT)
  if (opsPort !== undefined && (!Number.isInteger(opsPort) || opsPort < 1 || opsPort > 65535)) throw new Error('HACHIMI_OPS_PORT 无效')
  const enabled = (value = 'true') => {
    if (value !== 'true' && value !== 'false') throw new Error('功能开关必须为 true 或 false')
    return value === 'true'
  }
  const lifetime = Number(env.HACHIMI_TEST_PERMISSION_TTL_MS)
  const routineLifetime = Number(env.HACHIMI_TEST_ROUTINE_PERMISSION_TTL_MS)
  const rawSlots = env.HACHIMI_MAX_WORKER_SLOTS?.trim()
  const slots = rawSlots === undefined || rawSlots === '' ? undefined : Number(rawSlots)
  if (slots !== undefined && (!Number.isSafeInteger(slots) || slots < 1)) throw new Error('Worker 槽位数无效')
  const workerVerified = enabled(env.HACHIMI_WORKBENCH_WORKER_VERIFIED ?? 'false')
  const workerSocket = workerVerified && env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET !== env.HACHIMI_EXECUTOR_SOCKET
    ? env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET : undefined
  const routerCoordinationDisabled = env.HACHIMI_ROUTER_MODEL_COORDINATION === 'false'
  const routerVerified = !isolated && !routerCoordinationDisabled && env.HACHIMI_ROUTER_VERIFIED !== 'false'
  const routerEnabled = !routerCoordinationDisabled && env.HACHIMI_ROUTER_VERIFIED !== 'false'
    && (routerVerified || env.HACHIMI_ROUTER_MODEL_COORDINATION === 'true')
  const multislotVerified = enabled(env.HACHIMI_WORKBENCH_MULTISLOT_VERIFIED ?? 'true')
  const outbound = createOutboundHttp({ isolated, localMode, env })
  const pushConfig = resolvePushConfig(env, isolated, outbound)
  const brokerPort = env.HACHIMI_BROKER_PORT === undefined
    ? (workerSocket ? defaultScopedBrokerPort : undefined) : Number(env.HACHIMI_BROKER_PORT)
  if (env.HACHIMI_BROKER_FIREWALL_STATE) {
    const applied = readFileSync(env.HACHIMI_BROKER_FIREWALL_STATE, 'utf8').trim()
    if (!brokerPort || String(brokerPort) !== applied) throw new Error('broker_firewall_port_mismatch')
  }
  return {
    routerResidentReserveMiB: Number(env.HACHIMI_ROUTER_RESIDENT_RESERVE_MIB ?? defaultRouterReserveMiB),
    routerSessionCache: {
      idleMs: env.HACHIMI_ROUTER_CACHE_IDLE_MS === undefined ? undefined : Number(env.HACHIMI_ROUTER_CACHE_IDLE_MS),
      compactTimeoutMs: Number(env.HACHIMI_ROUTER_COMPACT_TIMEOUT_MS ?? 30_000),
      compactThresholdTokens: env.HACHIMI_ROUTER_COMPACT_THRESHOLD_TOKENS === undefined ? undefined : Number(env.HACHIMI_ROUTER_COMPACT_THRESHOLD_TOKENS),
      compactInstructions: env.HACHIMI_ROUTER_COMPACT_INSTRUCTIONS,
    },
    workerSessionCache: {
      autoCompactIdleMs: Number(env.HACHIMI_WORKER_AUTO_COMPACT_IDLE_MS ?? 30 * 60_000),
      autoCompactThresholdTokens: Number(env.HACHIMI_WORKER_AUTO_COMPACT_THRESHOLD_TOKENS ?? 60_000),
      autoCompactTimeoutMs: Number(env.HACHIMI_WORKER_AUTO_COMPACT_TIMEOUT_MS ?? 30_000),
      idleMs: env.HACHIMI_WORKER_CACHE_IDLE_MS === undefined ? undefined : Number(env.HACHIMI_WORKER_CACHE_IDLE_MS),
      contextTokens: env.HACHIMI_WORKER_CACHE_CONTEXT_TOKENS === undefined ? undefined : Number(env.HACHIMI_WORKER_CACHE_CONTEXT_TOKENS),
    },
    localMode, bindHost, opsPort, gatewayPort: Number(env.HACHIMI_PORT ?? 8787), agyAuth: agyAuthOptions(env),
    updaterSocket: env.HACHIMI_UPDATER_SOCKET?.trim() || undefined,
    localWorker, localAgyHome: env.HACHIMI_AGY_HOME,
    publicOrigin: env.HACHIMI_PUBLIC_ORIGIN,
    projectRoots: env.HACHIMI_PROJECT_ROOTS ?? (!isolated && localMode && process.platform === 'darwin' ? '/' : undefined),
    projectVerified: enabled(env.HACHIMI_PROJECT_EXECUTION_VERIFIED ?? String(!isolated)),
    projectRuntime: env.HACHIMI_PROJECT_RUNTIME,
    projectRuntimeWrites: isolated && env.HACHIMI_TEST_PROJECT_IO ? env.HACHIMI_TEST_PROJECT_IO.split(':') : undefined,
    projectSocket: env.HACHIMI_PROJECT_EXECUTOR_SOCKET,
    ...gatewayAppsOptions(env),
    sttBrokerUrl: (env.HACHIMI_STT_BROKER_URL ?? env.HACHIMI_DEFAULT_STT_BROKER_URL)?.trim() || undefined,
    sttBrokerRegistrationToken: env.HACHIMI_STT_BROKER_REGISTRATION_TOKEN?.trim() || undefined,
    outbound,
    ...(pushConfig.mode === 'isolated' ? { apns: pushConfig.client } : {}),
    ...(pushConfig.mode === 'direct' ? { apns: pushConfig.client, apnsKeyPath: pushConfig.keyPath } : {}),
    ...(pushConfig.mode === 'disabled' ? { pushDisabled: true } : {}),
    ...(pushConfig.mode === 'relay' ? {
      pushRelayUrl: pushConfig.url,
      pushRelayRegistrationToken: pushConfig.registrationToken,
    } : {}),
    heartbeat: heartbeatFromEnvironment(env, workspace, isolated),
    ambient: { activeHours: ambientHoursFromEnvironment(env) },
    resetHeartbeat: env.HACHIMI_HEARTBEAT_ENABLED === 'false',
    ...desktopOptions(env, enabled),
    remindersEnabled: enabled(env.HACHIMI_REMINDERS_ENABLED),
    interactiveEnabled: enabled(env.HACHIMI_INTERACTIVE_ENABLED),
    isolated,
    ...(isolated && env.HACHIMI_TEST_WORKER_MEMORY_BYTES && {
      memoryProbe: () => ({ hostMemAvailable: Number(env.HACHIMI_TEST_WORKER_MEMORY_BYTES), cgroupAvailable: Infinity }),
    }),
    uploadQuota: isolated && env.HACHIMI_TEST_UPLOAD_QUOTA_BYTES ? Number(env.HACHIMI_TEST_UPLOAD_QUOTA_BYTES) : undefined,
    dataDir: env.HACHIMI_DATA_DIR,
    vaultKeysPath: env.HACHIMI_VAULT_KEYS_PATH,
    vaultOpsToken: env.HACHIMI_VAULT_OPS_TOKEN,
    brokerPort,
    workerSlots: multislotVerified ? slots : 1,
    attachmentsVerified: enabled(env.HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED ?? String(localWorker)),
    routerEnabled, routerCoordinationDisabled, routerVerified,
    routerFingerprint: env.HACHIMI_ROUTER_VERIFIED_FINGERPRINT?.trim() || undefined,
    routerAcpSocket: env.HACHIMI_ROUTER_ACP_SOCKET,
    routerCoordPort: env.HACHIMI_ROUTER_COORD_PORT === undefined ? undefined : Number(env.HACHIMI_ROUTER_COORD_PORT),
    routerReservedPorts: [Number(env.HACHIMI_PORT ?? 8787), ...(opsPort ? [opsPort] : [])],
    routerModelPreference: env.HACHIMI_ROUTER_MODEL?.trim() || undefined,
    routerThoughtPreference: env.HACHIMI_ROUTER_THOUGHT_LEVEL?.trim() || undefined,
    workerSocket,
    routerSocket: routerEnabled && env.HACHIMI_ROUTER_MODEL_SOCKET !== env.HACHIMI_EXECUTOR_SOCKET
      && env.HACHIMI_ROUTER_MODEL_SOCKET !== env.HACHIMI_WORKBENCH_EXECUTOR_SOCKET
      && env.HACHIMI_ROUTER_MODEL_SOCKET !== env.HACHIMI_ROUTER_ACP_SOCKET ? env.HACHIMI_ROUTER_MODEL_SOCKET : undefined,
    path: env.HACHIMI_DATABASE ?? 'hachimi.sqlite',
    token: env.HACHIMI_AUTH_TOKEN ?? '',
    gateDir: env.HACHIMI_TEST_GATE_DIR,
    routinePermissionLifetimeMs: isolated && Number.isSafeInteger(routineLifetime) && routineLifetime > 0 ? routineLifetime : undefined,
    permissionLifetimeMs: fakeAgy && Number.isSafeInteger(lifetime) && lifetime > 0 && lifetime <= 3600000 ? lifetime : undefined,
    launch: {
      executable: env.HACHIMI_AGY ?? 'agy',
      args: agyAcpArgs,
      cwd: workspace,
      fakeAgy,
      stderrLogPath: env.HACHIMI_ACP_STDERR_LOG,
      executorSocket: isolated ? undefined : env.HACHIMI_EXECUTOR_SOCKET,
    },
  }
}
