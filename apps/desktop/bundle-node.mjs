import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const NODE_VERSION = 'v24.11.1'
const CHECKSUMS = {
  arm64: 'b05aa3a66efe680023f930bd5af3fdbbd542794da5644ca2ad711d68cbd4dc35',
  x64: '096081b6d6fcdd3f5ba0f5f1d44a47e83037ad2e78eada26671c252fe64dd111',
}

function parseArch(argv) {
  let explicit = ''
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--') continue
    if (arg === '--arch') {
      const next = argv[index + 1]
      if (!next) throw new Error('Missing value for --arch (expected arm64 or x64)')
      explicit = next
      index += 1
      continue
    }
    if (arg.startsWith('--arch=')) {
      explicit = arg.slice('--arch='.length)
      continue
    }
    throw new Error(`Unsupported argument: ${arg}`)
  }
  const arch = explicit || process.env.HACHIMI_NODE_ARCH || process.arch
  if (arch !== 'arm64' && arch !== 'x64') {
    throw new Error(`Unsupported macOS architecture "${arch}". Expected arm64 or x64.`)
  }
  return arch
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function readTarString(header, start, length) {
  const slice = header.subarray(start, start + length)
  const nul = slice.indexOf(0)
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8')
}

function parsePaxPath(payload) {
  const text = payload.toString('utf8')
  let offset = 0
  while (offset < text.length) {
    const space = text.indexOf(' ', offset)
    if (space === -1) break
    const len = Number.parseInt(text.slice(offset, space), 10)
    if (!Number.isFinite(len) || len <= 0) break
    const record = text.slice(space + 1, offset + len)
    if (record.startsWith('path=')) {
      return record.slice('path='.length).replace(/\n$/u, '')
    }
    offset += len
  }
  return null
}

function extractTarFile(tarBuffer, targetPath) {
  let offset = 0
  let nextPaxPath = null
  let nextGnuLongName = null

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break

    const name = readTarString(header, 0, 100)
    const sizeText = readTarString(header, 124, 12).trim()
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`Invalid tar entry size "${sizeText}" at offset ${offset}`)
    }
    const typeFlag = String.fromCharCode(header[156] ?? 0)
    const prefix = readTarString(header, 345, 155)
    const defaultPath = prefix ? `${prefix}/${name}` : name
    const entryPath = nextPaxPath ?? nextGnuLongName ?? defaultPath
    nextPaxPath = null
    nextGnuLongName = null

    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tarBuffer.length) {
      throw new Error(`Truncated tar entry "${entryPath}"`)
    }

    if (typeFlag === 'x') {
      nextPaxPath = parsePaxPath(tarBuffer.subarray(dataStart, dataEnd))
    } else if (typeFlag === 'L') {
      nextGnuLongName = tarBuffer.subarray(dataStart, dataEnd).toString('utf8').replace(/\0+$/u, '')
    } else if ((typeFlag === '0' || typeFlag === '\0') && entryPath === targetPath) {
      return tarBuffer.subarray(dataStart, dataEnd)
    }

    offset = dataStart + Math.ceil(size / 512) * 512
  }

  throw new Error(`Missing "${targetPath}" inside Node archive`)
}

async function ensureTarball(arch) {
  const expectedSha = CHECKSUMS[arch]
  const archiveName = `node-${NODE_VERSION}-darwin-${arch}.tar.gz`
  const cacheDir = join(homedir(), '.cache', 'hachimi-desktop-node')
  const cachePath = join(cacheDir, archiveName)

  const cachedStat = await stat(cachePath).catch(() => null)
  if (cachedStat?.isFile()) {
    const cachedBytes = await readFile(cachePath)
    if (sha256(cachedBytes) === expectedSha) {
      return cachedBytes
    }
    console.warn(`Cached ${archiveName} checksum mismatch; re-downloading.`)
  }

  const url = `https://nodejs.org/dist/${NODE_VERSION}/${archiveName}`
  console.log(`Downloading ${url}...`)
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${response.status} ${response.statusText}`)
  }
  const downloaded = Buffer.from(await response.arrayBuffer())
  const actualSha = sha256(downloaded)
  if (actualSha !== expectedSha) {
    throw new Error(`SHA-256 mismatch for ${archiveName}: expected ${expectedSha}, got ${actualSha}`)
  }

  await mkdir(cacheDir, { recursive: true })
  const tmpCache = `${cachePath}.tmp-${process.pid}`
  await writeFile(tmpCache, downloaded)
  await rename(tmpCache, cachePath)
  return downloaded
}

const arch = parseArch(process.argv.slice(2))
const tarball = await ensureTarball(arch)
const tarBuffer = gunzipSync(tarball)
const targetInArchive = `node-${NODE_VERSION}-darwin-${arch}/bin/node`
const nodeBinary = extractTarFile(tarBuffer, targetInArchive)

const outputPath = fileURLToPath(new URL('./dist/node-runtime/node', import.meta.url))
await mkdir(dirname(outputPath), { recursive: true })
const tmpOutput = `${outputPath}.tmp-${process.pid}`
try {
  await writeFile(tmpOutput, nodeBinary)
  await chmod(tmpOutput, 0o755)
  await rename(tmpOutput, outputPath)
} catch (error) {
  await rm(tmpOutput, { force: true }).catch(() => undefined)
  throw error
}

console.log(`Staged Node ${NODE_VERSION} (${arch}) -> ${outputPath}`)
