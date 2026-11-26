import { z } from 'zod'

export const desktopModeSchema = z.enum(['view', 'takeover'])
export const desktopDeviceSchema = z.strictObject({ deviceId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u) })
export const desktopTicketRequestSchema = desktopDeviceSchema.extend({ mode: desktopModeSchema })
export const capabilitiesSchema = z.strictObject({ desktopEnabled: z.boolean() })

export type DesktopMode = z.infer<typeof desktopModeSchema>
