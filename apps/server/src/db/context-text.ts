export function limitBytes(text: string, limit: number) {
  if (limit <= 0) return ''
  const bytes = Buffer.from(text)
  if (bytes.length <= limit) return text
  while ((bytes[limit]! & 0xc0) === 0x80) limit--
  return bytes.subarray(0, limit).toString('utf8')
}

export function limitBytesHeadTail(text: string, maxBytes: number, tailRatio = 0.65): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(text)
  if (bytes.length <= maxBytes) return text
  const marker = '\n…[已省略中间内容]…\n'
  const markerBytes = Buffer.byteLength(marker)
  if (maxBytes <= markerBytes + 16) return limitBytes(text, maxBytes)
  const tailBudget = Math.floor((maxBytes - markerBytes) * tailRatio)
  const headBudget = maxBytes - markerBytes - tailBudget
  const head = limitBytes(text, headBudget)
  let tailStart = Math.max(0, bytes.length - tailBudget)
  while (tailStart < bytes.length && (bytes[tailStart]! & 0xc0) === 0x80) tailStart++
  const tail = bytes.subarray(tailStart).toString('utf8')
  return head + marker + tail
}
