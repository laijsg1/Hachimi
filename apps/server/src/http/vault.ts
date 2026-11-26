import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Gateway } from '../services/gateway.ts'
import { VaultOperationError } from '../services/vault-operations.ts'
import { readJson, sendJson } from './json.ts'

const resetConfirmation = z.strictObject({ confirm: z.literal('reset_locked_vault') })

export function isVaultOps(path: string, method: string | undefined) {
  return method === 'POST' && (path === '/api/vault/rotate' || path === '/api/vault/reset-locked')
}

export async function vaultRoute(request: IncomingMessage, response: ServerResponse, gateway: Gateway, path: string) {
  if (request.method === 'GET' && path === '/api/vault/status') return sendJson(response, 200, gateway.vault.status())
  if (!isVaultOps(path, request.method)) return sendJson(response, 404, { error: '资源不存在' })
  try {
    if (path === '/api/vault/rotate') return sendJson(response, 200, gateway.vault.rotate())
    await readJson(request, resetConfirmation)
    return sendJson(response, 200, gateway.vault.resetLockedStore())
  } catch (error) {
    if (error instanceof VaultOperationError) return sendJson(response, error.status, { error: error.message })
    throw error
  }
}
