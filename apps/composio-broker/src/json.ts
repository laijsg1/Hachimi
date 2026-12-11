export function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export const identifier = /^[A-Za-z0-9_-]{1,128}$/u

export class BodyLimitError extends Error {}

export async function readText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) throw new Error('missing_body')
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let length = 0
  let text = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      length += chunk.value.byteLength
      if (length > limit) throw new BodyLimitError()
      text += decoder.decode(chunk.value, { stream: true })
    }
    return text + decoder.decode()
  } catch (error) {
    void reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
}

export async function readJson(body: ReadableStream<Uint8Array> | null, limit: number): Promise<unknown> {
  return JSON.parse(await readText(body, limit)) as unknown
}
