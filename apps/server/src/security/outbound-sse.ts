import { StringDecoder } from 'node:string_decoder'

export type ServerSentEvent = { type: string; data: string }

export function createSseReader(onEvent: (event: ServerSentEvent) => boolean) {
  const decoder = new StringDecoder()
  let pending = ''
  let type = ''
  let data: string[] = []
  let skipLf = false
  return (chunk: Buffer) => {
    let text = decoder.write(chunk)
    if (skipLf && text.startsWith('\n')) text = text.slice(1)
    if (text) skipLf = text.endsWith('\r')
    const lines = (pending + text).split(/\r\n|\r|\n/u)
    pending = lines.pop() ?? ''
    for (const line of lines) {
      if (line === '') {
        const event = data.length ? { type: type || 'message', data: data.join('\n') } : undefined
        type = ''
        data = []
        if (event && onEvent(event)) return true
      } else if (line.startsWith('data:') || line === 'data') {
        data.push(line.slice(5).replace(/^ /u, ''))
      } else if (line.startsWith('event:')) {
        type = line.slice(6).replace(/^ /u, '')
      }
    }
    return false
  }
}
