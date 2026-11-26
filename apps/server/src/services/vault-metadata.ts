import type { VaultStore } from '../security/vault-store.ts'
import { BrokerError } from './broker-http.ts'
import { withRedactor } from './connector-redaction.ts'

export function assertVaultMetadata(vault: VaultStore, metadata: (string | undefined)[], supplied: (string | null | undefined)[] = []) {
  const values = metadata.filter((value): value is string => value !== undefined)
  const secrets = supplied.flatMap((value) => value ? [value, encodeURIComponent(value)] : [])
  if (withRedactor(vault, (redact) => values.some((value) => redact(value) !== value || secrets.some((secret) => value.includes(secret))))) {
    throw new BrokerError(400, 'vault_metadata_contains_secret')
  }
}
