import { z } from 'zod'
import { decodePairingBundle } from './pairing.ts'

const hostname = /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/u

function validHost(value: string) {
  if (hostname.test(value)) return !/^[\d.]+$/u.test(value) || URL.parse('https://' + value)?.hostname === value
  const bare = value.replace(/^\[(.*)\]$/u, '$1')
  return /^[a-fA-F\d:]+$/u.test(bare) && bare.includes(':') && URL.parse('https://[' + bare + ']') !== null
}

export const vpsProvisionRequestSchema = z.strictObject({
  host: z.string().refine(validHost, 'VPS IP / 主机无效'),
  user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/u, 'SSH 用户名无效'),
  port: z.int().min(1).max(65535),
  keyPath: z.string().min(2).max(4096).refine((path) => /^(?:~\/|\/)/u.test(path) && !/\p{Cc}/u.test(path), 'SSH 密钥必须使用绝对路径或 ~/ 路径'),
})

export type VpsProvisionRequest = z.infer<typeof vpsProvisionRequestSchema>

export const vpsProvisionStageSchema = z.enum(['connecting', 'installing', 'pairing'])
export type VpsProvisionStage = z.infer<typeof vpsProvisionStageSchema>
export const vpsProvisionEventSchema = z.union([
  z.strictObject({ stage: vpsProvisionStageSchema }),
  z.strictObject({ pairing: z.string().refine((value) => {
    try { decodePairingBundle(value); return true } catch { return false }
  }) }),
  z.strictObject({ error: z.string() }),
])
