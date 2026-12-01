export const templateSimilarityLimit = 0.6

export function fiveGrams(text: string): Set<string> {
  const tokens = text.normalize('NFKC').toLowerCase().match(/[\u4e00-\u9fff]|[a-z0-9]+/gu) ?? []
  const normalized = tokens.map((token) => token.replace(/[0-9]+/gu, '0'))
  const grams = new Set<string>()
  for (let index = 0; index <= normalized.length - 5; index++) {
    grams.add(normalized.slice(index, index + 5).join(' '))
  }
  return grams
}

export function gramJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a]
  if (!smaller.size) return 0
  let shared = 0
  for (const gram of smaller) if (larger.has(gram)) shared++
  return shared / (smaller.size + larger.size - shared)
}

export function fiveGramJaccard(a: string, b: string): number {
  return gramJaccard(fiveGrams(a), fiveGrams(b))
}

export function clusterShare(grams: readonly ReadonlySet<string>[]): number {
  if (!grams.length) return 0
  const parents = grams.map((_, index) => index)
  const sizes = grams.map(() => 1)
  function root(index: number): number {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]!]!
      index = parents[index]!
    }
    return index
  }
  for (const [index, current] of grams.entries()) {
    for (let previous = 0; previous < index; previous++) {
      if (gramJaccard(current, grams[previous]!) < templateSimilarityLimit) continue
      const a = root(index)
      const b = root(previous)
      if (a !== b) {
        parents[b] = a
        sizes[a] = sizes[a]! + sizes[b]!
      }
    }
  }
  return Math.max(...sizes) / grams.length
}

export function maxClusterShare(texts: readonly string[]): number {
  return clusterShare(texts.map(fiveGrams))
}
