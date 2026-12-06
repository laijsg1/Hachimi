import { t } from '../i18n/index.ts'

const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'
const eccWords = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28]
const eccBlocks = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49]

function rawWords(version: number) {
  let modules = 16 * version ** 2 + 128 * version + 64
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2
    modules -= (25 * align - 10) * align - 55
  }
  if (version >= 7) modules -= 36
  return Math.floor(modules / 8)
}

function multiply(left: number, right: number) {
  let result = 0
  for (let bit = 0; bit < 8; bit++) {
    if (right & (1 << bit)) result ^= left
    left = (left << 1) ^ ((left & 128) ? 0x11d : 0)
  }
  return result
}

function interleave(words: number[], version: number) {
  const total = rawWords(version)
  const blockCount = eccBlocks[version]!
  const degree = eccWords[version]!
  let polynomial = [1]
  let root = 1
  for (let term = 0; term < degree; term++) {
    polynomial = [...polynomial, 0].map((value, index) => value ^ multiply(polynomial[index - 1] ?? 0, root))
    root = multiply(root, 2)
  }
  const blocks: number[][] = []
  const remainders: number[][] = []
  const shortBlocks = blockCount - total % blockCount
  let offset = 0
  for (let block = 0; block < blockCount; block++) {
    const size = Math.floor(total / blockCount) - degree + Number(block >= shortBlocks)
    const data = words.slice(offset, offset + size)
    offset += size
    blocks.push(data)
    let remainder = Array<number>(degree).fill(0)
    for (const word of data) {
      const factor = word ^ remainder[0]!
      remainder = [...remainder.slice(1), 0].map((value, index) => value ^ multiply(polynomial[index + 1]!, factor))
    }
    remainders.push(remainder)
  }
  return [blocks, remainders].flatMap((rows) => {
    const output: number[] = []
    for (let col = 0; col < rows.at(-1)!.length; col++) {
      for (const row of rows) if (col < row.length) output.push(row[col]!)
    }
    return output
  })
}

function encode(text: string) {
  const bytes = new TextEncoder().encode(text)
  const alphanumeric = [...text].every((char) => alphabet.includes(char))
  const eci = !alphanumeric && bytes.some((value) => value >= 128)
  const count = alphanumeric ? text.length : bytes.length
  const body = alphanumeric ? Math.floor(count / 2) * 11 + (count % 2) * 6 : count * 8
  let version = 1
  let capacity = 0
  let countBits = 0
  for (; version <= 40; version++) {
    capacity = (rawWords(version) - eccWords[version]! * eccBlocks[version]!) * 8
    countBits = alphanumeric ? 9 + Number(version >= 10) * 2 + Number(version >= 27) * 2 : version < 10 ? 8 : 16
    if (count < 2 ** countBits && 4 + countBits + body + (eci ? 12 : 0) <= capacity) break
  }
  if (version > 40) throw new Error(t('errors.qrCapacityExceeded'))
  const bits: number[] = []
  function add(value: number, width: number) {
    for (let bit = width - 1; bit >= 0; bit--) bits.push((value >>> bit) & 1)
  }
  if (eci) add(0x71a, 12)
  add(alphanumeric ? 2 : 4, 4)
  add(count, countBits)
  if (alphanumeric) {
    let index = 0
    while (index + 1 < text.length) {
      add(alphabet.indexOf(text[index]!) * 45 + alphabet.indexOf(text[index + 1]!), 11)
      index += 2
    }
    if (index < text.length) add(alphabet.indexOf(text[index]!), 6)
  } else {
    for (const byte of bytes) add(byte, 8)
  }
  add(0, Math.min(4, capacity - bits.length))
  add(0, (8 - bits.length % 8) % 8)
  for (let pad = 0; bits.length < capacity; pad++) add(pad % 2 === 0 ? 0xec : 0x11, 8)
  const words: number[] = []
  for (let offset = 0; offset < bits.length; offset += 8) {
    words.push(bits.slice(offset, offset + 8).reduce((word, bit) => word * 2 + bit, 0))
  }
  return { version, words: interleave(words, version) }
}

type Matrix = number[][]
const blank = (size: number) => Array.from({ length: size }, () => Array<number>(size).fill(-1))

function bch(data: number, shift: number, polynomial: number) {
  let remainder = data << shift
  for (let bit = 31 - Math.clz32(remainder); bit >= shift; bit--) {
    if ((remainder >>> bit) & 1) remainder ^= polynomial << (bit - shift)
  }
  return (data << shift) | remainder
}

function format(matrix: Matrix, mask: number) {
  const size = matrix.length
  const bits = bch(mask, 10, 0x537) ^ 0x5412
  for (let i = 0; i < 15; i++) {
    const value = (bits >>> i) & 1
    if (i < 8) {
      matrix[i < 6 ? i : i + 1]![8] = value
      matrix[8]![size - 1 - i] = value
    } else {
      matrix[8]![i === 8 ? 7 : 14 - i] = value
      matrix[size - 15 + i]![8] = value
    }
  }
  matrix[size - 8]![8] = 1
}

function patterns(version: number) {
  const size = 17 + version * 4
  const matrix = blank(size)
  function square(x: number, y: number, radius: number, dark: (distance: number) => boolean) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const row = matrix[y + dy]
        if (row && x + dx >= 0 && x + dx < size) row[x + dx] = Number(dark(Math.max(Math.abs(dx), Math.abs(dy))))
      }
    }
  }
  for (let i = 0; i < size; i++) {
    matrix[6]![i] = Number(i % 2 === 0)
    matrix[i]![6] = Number(i % 2 === 0)
  }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    square(x, y, 4, (distance) => distance !== 2 && distance !== 4)
  }
  if (version >= 2) {
    const count = Math.floor(version / 7) + 2
    const step = version === 32 ? 26 : Math.floor((version * 4 + count * 2 + 1) / (count * 2 - 2)) * 2
    const centers = [6, ...Array.from({ length: count - 1 }, (_, i) => size - 7 - (count - 2 - i) * step)]
    for (const x of centers) {
      for (const y of centers) {
        if ((x === 6 && (y === 6 || y === size - 7)) || (y === 6 && x === size - 7)) continue
        square(x, y, 2, (distance) => distance !== 1)
      }
    }
  }
  if (version >= 7) {
    const bits = bch(version, 12, 0x1f25)
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + i % 3
      const b = Math.floor(i / 3)
      matrix[a]![b] = matrix[b]![a] = (bits >>> i) & 1
    }
  }
  format(matrix, 0)
  return matrix
}

const masks = [
  (x: number, y: number) => (x + y) % 2 === 0,
  (_x: number, y: number) => y % 2 === 0,
  (x: number) => x % 3 === 0,
  (x: number, y: number) => (x + y) % 3 === 0,
  (x: number, y: number) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x: number, y: number) => x * y % 2 + x * y % 3 === 0,
  (x: number, y: number) => (x * y % 2 + x * y % 3) % 2 === 0,
  (x: number, y: number) => ((x + y) % 2 + x * y % 3) % 2 === 0,
]

function placement(matrix: Matrix, words: number[]) {
  const cells: [number, number, number][] = []
  const size = matrix.length
  let bit = 0
  let upwards = true
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--
    for (let row = 0; row < size; row++) {
      const y = upwards ? size - 1 - row : row
      for (const x of [col, col - 1]) {
        if (matrix[y]![x] !== -1) continue
        cells.push([x, y, ((words[bit >>> 3] ?? 0) >>> (7 - bit % 8)) & 1])
        bit++
      }
    }
    upwards = !upwards
  }
  return cells
}

function linePenalty(line: string) {
  let score = 0
  for (const run of line.match(/1{5,}|0{5,}/gu) ?? []) score += run.length - 2
  const padded = '0000' + line + '0000'
  score += [...padded.matchAll(/(?=00001011101|10111010000)/gu)].length * 40
  return score
}

function penalty(matrix: Matrix) {
  let score = 0
  let dark = 0
  for (let y = 0; y < matrix.length; y++) {
    score += linePenalty(matrix[y]!.join('')) + linePenalty(matrix.map((row) => row[y]).join(''))
    for (let x = 0; x < matrix.length; x++) {
      const value = matrix[y]![x]!
      dark += value
      if (matrix[y]![x + 1] === value && matrix[y + 1]?.[x] === value && matrix[y + 1]?.[x + 1] === value) score += 3
    }
  }
  return score + Math.floor(Math.abs(dark * 20 / matrix.length ** 2 - 10)) * 10
}

export function qrMatrix(text: string) {
  const { version, words } = encode(text)
  const base = patterns(version)
  const cells = placement(base, words)
  let bestScore = Infinity
  let best = base
  masks.forEach((mask, number) => {
    const matrix = base.map((row) => row.slice())
    for (const [x, y, bit] of cells) matrix[y]![x] = bit ^ Number(mask(x, y))
    format(matrix, number)
    const score = penalty(matrix)
    if (score < bestScore) {
      bestScore = score
      best = matrix
    }
  })
  return best
}
