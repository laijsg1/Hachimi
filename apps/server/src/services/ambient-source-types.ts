import { z } from 'zod'

export const ambientPageToken = z.string().regex(/^[A-Za-z0-9_+=./:%-]{1,2048}$/u)
export const ambientCursor = z.object({
  after: z.int().nonnegative().optional(), until: z.int().positive().optional(),
  token: ambientPageToken.optional(), visitedTokens: z.array(z.string()).max(32).optional(),
})
type Cursor = z.infer<typeof ambientCursor>
export type ReadWindow = Required<Pick<Cursor, 'after' | 'until'>> & Pick<Cursor, 'token'> & { historical?: boolean }

type ToolProperties = Readonly<Record<string, unknown>>
export type AmbientRecord = {
  id: string; group?: string; subject?: string; snippet?: string; bodyText?: string; recordedAt: number
  format?: string; privateRepository?: string; publicRepository?: string; context?: string; limited?: boolean
  direction?: 'inbound' | 'outbound'; sender?: string
}
export type SourcePage = { records: AmbientRecord[]; next?: string; limited?: boolean }
export type SourceAdapter = {
  displayName: string; listTools: readonly string[]; moreListTools?: readonly string[]; scope: string; hint: string
  compatScopes?: Readonly<Record<string, string>>; optionalDetailTools?: readonly string[]; prefetchDetail?: boolean
  requiredWitness?: string
  args: (window: ReadWindow, scope: string, properties: ToolProperties, tool: string) => object
  parse: (input: unknown, window: ReadWindow, scope: string, tool: string) => SourcePage
  supports?: (properties: ToolProperties, tool: string) => boolean
}

export const packet = (input: unknown) => z.record(z.string(), z.unknown()).safeParse(input).data ?? {}
export const string = (input: unknown) => typeof input === 'string' ? input : undefined
export const instant = (ms: number) => new Date(ms).toISOString()
export const dateValue = (input: unknown) => {
  const value = typeof input === 'number' || typeof input === 'string' ? String(input) : ''
  return /^\d{10,13}$/u.test(value) ? Number(value) * (value.length === 10 ? 1000 : 1) : Date.parse(value)
}
export const nextToken = (input: unknown) => ambientPageToken.safeParse(input).data
export const providerRows = (input: unknown): unknown[] => z.array(z.unknown()).max(1000).parse(input)
export const bodyText = (input: unknown) => string(input)?.replace(/<[^<>]*>/gu, ' ').replace(/\s+/gu, ' ').trim()
export const validObjectId = (id: string) => /^[A-Za-z0-9_.:@/-]{1,256}$/u.test(id)

export function toolArg(properties: ToolProperties, names: readonly string[]) {
  return names.find((name) => Object.hasOwn(properties, name))
}

export function sourceArgs(properties: ToolProperties, args: readonly [readonly string[], unknown][]) {
  const guess = Object.keys(properties).length === 0
  return Object.fromEntries(args.flatMap(([names, value]) => {
    const name = guess ? names[0] : toolArg(properties, names)
    return name && value !== undefined ? [[name, value]] : []
  }))
}

export function withinSourceWindow(record: AmbientRecord, window: ReadWindow) {
  return validObjectId(record.id) && Number.isFinite(record.recordedAt)
    && record.recordedAt >= window.after && record.recordedAt < window.until
}
