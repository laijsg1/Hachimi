import { RequestError } from '@agentclientprotocol/sdk'
import type {
  ModelTierDiagnostic,
  ResolvedModelTier,
  RouterToolRejection,
  RouterToolRejectionDetail,
  RouterToolRejectionReason,
} from '../observability-types.ts'

export type AcpFailurePhase = 'launch' | 'initialize' | 'session_setup' | 'prompt' | 'wire' | 'unknown'

const routerToolRejectionReasons = new Set<RouterToolRejectionReason>([
  'wrong_session',
  'missing_round',
  'compacting',
  'invalid_tool_call_id',
  'untracked_tool_update',
  'disallowed_tool',
])

const routerToolRejectionDetails = new Set<RouterToolRejectionDetail>([
  'schema_prefix_mismatch',
  'schema_filename_disallowed',
  'schema_fs_containment',
  'non_schema_path',
])

function sanitizeRouterToolRejectionDetail(detailCode: unknown): RouterToolRejectionDetail | undefined {
  return typeof detailCode === 'string' && routerToolRejectionDetails.has(detailCode as RouterToolRejectionDetail)
    ? detailCode as RouterToolRejectionDetail
    : undefined
}

export function sanitizeRouterToolName(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined
  const trimmed = name.trim()
  if (!trimmed) return undefined
  if (/^[A-Za-z0-9_.:-]{1,80}$/u.test(trimmed)) return trimmed
  return 'invalid_tool_name'
}

export class RouterToolForbiddenError extends Error {
  readonly rejection: RouterToolRejection

  constructor(rejection: RouterToolRejection) {
    super('router_tool_forbidden')
    this.name = 'RouterToolForbiddenError'
    const sanitizedToolName = sanitizeRouterToolName(rejection.toolName)
    const sanitizedDetailCode = sanitizeRouterToolRejectionDetail(rejection.detailCode)
    this.rejection = {
      reason: rejection.reason,
      ...(sanitizedDetailCode && { detailCode: sanitizedDetailCode }),
      frameType: rejection.frameType,
      ...(sanitizedToolName && { toolName: sanitizedToolName }),
    }
  }
}

function readRouterToolRejection(error: unknown): RouterToolRejection | undefined {
  if (!error || typeof error !== 'object' || !('rejection' in error)) return undefined
  const raw = (error as { rejection: unknown }).rejection
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const { reason, detailCode, frameType, toolName } = raw as Record<string, unknown>
  if (typeof reason !== 'string' || !routerToolRejectionReasons.has(reason as RouterToolRejectionReason)) return undefined
  if (frameType !== 'tool_call' && frameType !== 'tool_call_update') return undefined
  const sanitizedToolName = sanitizeRouterToolName(toolName)
  const sanitizedDetailCode = sanitizeRouterToolRejectionDetail(detailCode)
  return {
    reason: reason as RouterToolRejectionReason,
    ...(sanitizedDetailCode && { detailCode: sanitizedDetailCode }),
    frameType,
    ...(sanitizedToolName && { toolName: sanitizedToolName }),
  }
}

const modelUnavailableMessages = new Set([
  'router_model_unreported',
  'router_config_unconfirmed',
  'router_resume_model_changed',
  'router_resume_provider_changed',
  'router_vps_purging',
  'ACP model unavailable',
  'ACP thought_level unavailable',
  'ACP restored model or thought_level was not confirmed',
])

const spawnErrorMessages = new Set([
  '执行器监督进程启动失败',
  '执行器 stdio 不可用',
  'router_vps_unavailable',
  'router_vps_identity_mismatch',
  'router_socket_closed',
  'router_socket_handshake_invalid',
  'router_cwd_invalid',
])

const spawnErrorCodes = new Set(['ENOENT', 'EACCES', 'EPERM', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EMFILE', 'ENFILE'])

const protocolErrorMessages = new Set([
  'router_wire_invalid',
  'router_permission_forbidden',
  'router_tool_forbidden',
  'router_zero_tool_update_forbidden',
  'router_agent_method_forbidden',
  'router_response_invalid',
  'router_mode_forbidden',
  'router_update_forbidden',
  'router_coord_server_missing',
  'router_session_reused',
  'router_storage_unconfirmed',
  'router_frame_limit',
  'router_frame_invalid',
  '执行器未协商 ACP v1',
])

function sanitizeDetail(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, 240)
}

function requestErrorHttpStatus(error: RequestError): number | undefined {
  const { code, data } = error
  if (code === -32000 && typeof data === 'object' && data && 'status' in data && typeof data.status === 'number') {
    return data.status
  }
  if (code === 401 || code === 403 || code === 429 || code === 503) return code
  return undefined
}

function errorCodeOf(error: unknown): string | number | undefined {
  if (error instanceof RequestError) return error.code
  if (error && typeof error === 'object' && 'code' in error) {
    const { code } = error as { code: unknown }
    if (typeof code === 'string' || typeof code === 'number') return code
  }
  return undefined
}

export function classifyRouterAcpError(
  error: unknown,
  context: {
    phase?: AcpFailurePhase
    tier?: ResolvedModelTier
    resolvedModel?: string | null
    resolvedTier?: ResolvedModelTier | null
    resolvedThoughtLevel?: string | null
    signal?: AbortSignal
  } = {},
): ModelTierDiagnostic {
  const base: Omit<ModelTierDiagnostic, 'code'> = {
    ...(context.tier !== undefined && { tier: context.tier }),
    ...(context.resolvedModel !== undefined && { resolvedModel: context.resolvedModel }),
    ...(context.resolvedTier !== undefined && { resolvedTier: context.resolvedTier }),
    ...(context.resolvedThoughtLevel !== undefined && { resolvedThoughtLevel: context.resolvedThoughtLevel }),
  }
  const rawErrorCode = errorCodeOf(error)
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const detail = message ? sanitizeDetail(message) : undefined

  if (message === 'router_memory_unavailable') {
    return { ...base, code: 'ram_gate', detail }
  }
  if (message === 'router_credential_changed') {
    return { ...base, code: 'auth_error', detail }
  }
  if (error instanceof RequestError) {
    const httpStatus = requestErrorHttpStatus(error)
    if (
      httpStatus === 401
      || httpStatus === 403
      || (error.code === -32000 && /(?:auth(?:entication)? required|unauthorized)/iu.test(error.message))
    ) {
      return { ...base, code: 'auth_error', detail: detail ?? `rpc_${error.code}`, rawErrorCode: httpStatus ?? error.code }
    }
    if (
      httpStatus === 429
      || httpStatus === 503
      || (error.code === -32000 && /^rate limit/iu.test(error.message))
    ) {
      return { ...base, code: 'model_unavailable', detail: detail ?? `rpc_${error.code}`, rawErrorCode: httpStatus ?? error.code }
    }
    return { ...base, code: 'acp_protocol_error', detail: detail ?? `rpc_${error.code}`, rawErrorCode: error.code }
  }

  if (modelUnavailableMessages.has(message)) {
    return { ...base, code: 'model_unavailable', detail }
  }
  if (protocolErrorMessages.has(message) || message.startsWith('ACP ')) {
    const rejection = message === 'router_tool_forbidden' ? readRouterToolRejection(error) : undefined
    if (rejection) {
      const rejectionDetail = 'router_tool_forbidden:' + rejection.reason + ':' + rejection.frameType
        + (rejection.toolName ? ':' + rejection.toolName : '')
        + (rejection.detailCode ? ':' + rejection.detailCode : '')
      return {
        ...base,
        code: 'acp_protocol_error',
        detail: sanitizeDetail(rejectionDetail),
        rejectionReason: rejection.reason,
        ...(rejection.detailCode && { rejectionDetail: rejection.detailCode }),
        rejectedFrameType: rejection.frameType,
        ...(rejection.toolName && { rejectedToolName: rejection.toolName }),
        ...(rawErrorCode !== undefined && { rawErrorCode }),
      }
    }
    return { ...base, code: 'acp_protocol_error', detail, ...(rawErrorCode !== undefined && { rawErrorCode }) }
  }
  if (
    (error instanceof Error && error.name === 'TimeoutError')
    || (context.signal?.aborted && context.signal.reason === 'watchdog')
  ) {
    return { ...base, code: 'timeout', detail: detail ?? 'acp_timeout', ...(rawErrorCode !== undefined && { rawErrorCode }) }
  }
  if (message === 'router_event_yielded') {
    return { ...base, code: 'preempted', detail }
  }
  if (context.signal?.aborted && context.signal.reason !== 'watchdog') {
    const reasonText = typeof context.signal.reason === 'string'
      ? context.signal.reason
      : context.signal.reason instanceof Error
        ? context.signal.reason.message
        : undefined
    return { ...base, code: 'preempted', detail: reasonText ? sanitizeDetail(reasonText) : detail ?? 'aborted' }
  }
  if (
    spawnErrorMessages.has(message)
    || context.phase === 'launch'
    || (typeof rawErrorCode === 'string' && spawnErrorCodes.has(rawErrorCode))
  ) {
    return { ...base, code: 'acp_spawn_error', detail: detail ?? 'spawn_failed', ...(rawErrorCode !== undefined && { rawErrorCode }) }
  }

  return {
    ...base,
    code: 'unknown',
    ...(detail && { detail }),
    ...(rawErrorCode !== undefined && { rawErrorCode }),
  }
}
