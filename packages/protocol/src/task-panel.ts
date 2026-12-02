import { z } from 'zod'
import { primaryTasksResponseSchema } from './v2.ts'

export const taskPanelResponseSchema = primaryTasksResponseSchema.extend({ running: z.boolean() })
