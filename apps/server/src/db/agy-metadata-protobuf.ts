type Field = { number: number; value: number | Buffer }

export function protobuf(bytes: Uint8Array): Field[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const fields: Field[] = []
  let offset = 0
  function varint() {
    let value = 0n
    for (let shift = 0n; shift < 70n && offset < buffer.length; shift += 7n) {
      const byte = buffer[offset++]!
      value |= BigInt(byte & 127) << shift
      if (byte < 128) return value
    }
    throw new Error('Invalid protobuf varint')
  }
  while (offset < buffer.length) {
    const tag = Number(varint())
    const number = tag >>> 3
    const wire = tag & 7
    if (!number) throw new Error('Invalid protobuf field')
    if (wire === 0) {
      const value = varint()
      fields.push({ number, value: Number(value) })
      continue
    }
    const size = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > buffer.length) throw new Error('Invalid protobuf field size')
    if (wire === 2) fields.push({ number, value: buffer.subarray(offset, offset + size) })
    offset += size
  }
  return fields
}

export function bytes(fields: Field[], number: number) {
  return fields.flatMap((field) => field.number === number && Buffer.isBuffer(field.value) ? [field.value] : [])
}
export function text(fields: Field[], number: number) { return bytes(fields, number).map((value) => value.toString('utf8')).join('') }
export function number(fields: Field[], key: number) {
  const field = fields.find((field) => field.number === key && typeof field.value === 'number')
  return typeof field?.value === 'number' && Number.isSafeInteger(field.value) ? field.value : null
}

