import { VaultError } from '../security/vault-store.ts'
import type { McpBroker } from './mcp-broker.ts'

export class VaultOperationError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function run<T>(operation: () => T) {
  try {
    return operation()
  } catch (error) {
    if (error instanceof VaultError) throw new VaultOperationError(error.status, error.code)
    throw error
  }
}

export function vaultOperations(broker: McpBroker) {
  return {
    status: broker.vaultStatus,
    rotate: () => run(broker.rotateVault),
    resetLockedStore: () => run(broker.resetLockedStore),
  }
}
