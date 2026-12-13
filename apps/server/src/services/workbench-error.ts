import type { ModelTierDiagnostic } from '../observability-types.ts'

export class WorkbenchError extends Error {
  readonly status: number
  readonly diagnostic?: ModelTierDiagnostic

  constructor(status: number, message: string, diagnostic?: ModelTierDiagnostic) {
    super(message)
    this.status = status
    this.diagnostic = diagnostic
  }
}
