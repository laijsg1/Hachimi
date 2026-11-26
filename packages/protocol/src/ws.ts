import { z } from 'zod'
import {
  idSchema, messageSchema, permissionRequestSchema, protocolVersion, sessionSchema,
  timestampMsSchema, turnSchema,
} from './entities.ts'

const version = z.literal(protocolVersion)

export const dotStateSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('idle') }),
  z.strictObject({ status: z.literal('working'), turnId: idSchema, label: z.string().min(1), elapsedMs: timestampMsSchema }),
  z.strictObject({ status: z.literal('awaiting_permission'), turnId: idSchema, permissionId: idSchema }),
  z.strictObject({ status: z.literal('completed'), turnId: idSchema }),
  z.strictObject({ status: z.literal('cancelled'), turnId: idSchema }),
  z.strictObject({ status: z.literal('failed'), turnId: idSchema, reason: z.string().min(1) }),
  z.strictObject({ status: z.literal('interrupted'), turnId: idSchema }),
])

export const wsPersistentFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({ version, kind: z.literal('persistent'), type: z.literal('session.updated'), session: sessionSchema }),
  z.strictObject({ version, kind: z.literal('persistent'), type: z.literal('turn.updated'), turn: turnSchema }),
  z.strictObject({ version, kind: z.literal('persistent'), type: z.literal('message.created'), message: messageSchema }),
  z.strictObject({
    version, kind: z.literal('persistent'), type: z.literal('permission.updated'), permission: permissionRequestSchema,
  }),
  z.strictObject({
    version, kind: z.literal('persistent'), type: z.literal('scheduled_reminder'),
    runId: idSchema, message: messageSchema,
  }),
])

export const wsEphemeralFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    version, kind: z.literal('ephemeral'), type: z.literal('dot.state'), sessionId: idSchema, state: dotStateSchema,
  }),
  z.strictObject({ version, kind: z.literal('ephemeral'), type: z.literal('ping'), sentAtMs: timestampMsSchema }),
  z.strictObject({ version, kind: z.literal('ephemeral'), type: z.literal('pong'), sentAtMs: timestampMsSchema }),
  z.strictObject({
    version, kind: z.literal('ephemeral'), type: z.literal('app.state'), state: z.enum(['active', 'inactive', 'background']),
  }),
])

export const wsFrameSchema = z.union([wsPersistentFrameSchema, wsEphemeralFrameSchema])

export type DotState = z.infer<typeof dotStateSchema>
export type WsPersistentFrame = z.infer<typeof wsPersistentFrameSchema>
export type WsEphemeralFrame = z.infer<typeof wsEphemeralFrameSchema>
export type WsFrame = z.infer<typeof wsFrameSchema>
