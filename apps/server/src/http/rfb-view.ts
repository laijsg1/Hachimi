const version = Buffer.from('RFB 003.008\n')

const fenceEncoding = -312
const extendedClipboardEncoding = 0xc0a1e5ce | 0
const viewDisabledEncodings = new Set([fenceEncoding, extendedClipboardEncoding])

function viewEncodings(frame: Buffer) {
  const allowed = Buffer.alloc(frame.length)
  let length = 4
  for (let offset = 4; offset < frame.length; offset += 4) {
    const encoding = frame.readInt32BE(offset)
    if (viewDisabledEncodings.has(encoding)) continue
    allowed.writeInt32BE(encoding, length)
    length += 4
  }
  allowed[0] = 2
  allowed.writeUInt16BE((length - 4) / 4, 2)
  return allowed.subarray(0, length)
}

export function createRfbView(forward: (frame: Buffer) => void) {
  let phase: 'serverVersion' | 'clientVersion' | 'serverSecurity' | 'clientSecurity' | 'serverResult' | 'clientInit' | 'frames' = 'serverVersion'
  let client = Buffer.alloc(0)
  let server = Buffer.alloc(0)

  function receiveServer(chunk: Buffer) {
    if (phase === 'frames' || phase === 'clientInit') return true
    server = Buffer.concat([server, chunk])
    switch (phase) {
      case 'serverVersion':
        if (server.length < version.length) return true
        if (!server.equals(version)) return false
        phase = 'clientVersion'
        break
      case 'serverSecurity': {
        const count = server[0] ?? 0
        if (!count) return false
        if (server.length < count + 1) return true
        if (server.length !== count + 1 || !server.subarray(1).includes(1)) return false
        phase = 'clientSecurity'
        break
      }
      case 'serverResult':
        if (server.length < 4) return true
        if (server.length !== 4 || server.readUInt32BE() !== 0) return false
        phase = 'clientInit'
        break
      default: return false
    }
    server = Buffer.alloc(0)
    return true
  }

  function receiveClient(chunk: Buffer) {
    client = Buffer.concat([client, chunk])
    if (phase === 'clientVersion' && client.length < version.length) return true
    if (phase !== 'frames') {
      if (phase === 'clientVersion' && client.equals(version)) phase = 'serverSecurity'
      else if (phase === 'clientSecurity' && client.length === 1 && client[0] === 1) phase = 'serverResult'
      else if (phase === 'clientInit' && client.length === 1 && client[0] === 1) phase = 'frames'
      else return false
      forward(client)
      client = Buffer.alloc(0)
      return true
    }

    while (client.length) {
      const type = client[0]
      if (type !== 0 && type !== 2 && type !== 3 && type !== 150) return false
      if (type === 2 && client.length < 4) return true
      const length = type === 0 ? 20 : type === 2 ? 4 + 4 * client.readUInt16BE(2) : 10
      if (length > 4096) return false
      if (client.length < length) return true
      const frame = client.subarray(0, length)
      forward(type === 2 ? viewEncodings(frame) : frame)
      client = client.subarray(length)
    }
    return true
  }

  return { receiveServer, receiveClient }
}
