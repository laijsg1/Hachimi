import { modelUsageIdentifierSchema } from '@hachimi/protocol'

export function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function usageIdentifier(value: unknown): string | null {
  return modelUsageIdentifierSchema.safeParse(value).data ?? null
}

export const usageRowLimit = 4096
