import { z } from 'zod'

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)
const sha40 = z.string().regex(/^[a-f0-9]{40}$/u)
const sha64 = z.string().regex(/^[a-f0-9]{64}$/u)

export const allowedOpenLicenses = ['MIT', 'Apache-2.0', 'CC-BY-4.0', 'BSD-3-Clause', 'CC0-1.0'] as const

export const l1ProvenanceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('original'),
    family: id,
    source: text,
    adaptation: text,
    inspiredBy: text.optional(),
  }),
  z.strictObject({
    kind: z.literal('structure-adapted'),
    family: id,
    source: text,
    adaptation: text,
    revision: sha40,
    itemId: text,
    sourceContentHash: sha64,
    license: z.enum(allowedOpenLicenses),
    attribution: text,
    redistribution: text,
  }),
])

export type L1Provenance = z.infer<typeof l1ProvenanceSchema>
