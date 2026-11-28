export function limitBytes(text: string, limit: number) {
  if (limit <= 0) return ''
  const bytes = Buffer.from(text)
  if (bytes.length <= limit) return text
  while ((bytes[limit]! & 0xc0) === 0x80) limit--
  return bytes.subarray(0, limit).toString('utf8')
}
