// Mulberry32 with a one-based draw number. Use a dedicated public seed, never a proxy credential.
export function sampleIndex(seed: number, draw: number, count: number) {
  let t = (seed + Math.imul(draw, 0x6d2b79f5)) | 0
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return Math.floor(((t ^ (t >>> 14)) >>> 0) / 0x100000000 * count)
}

export function minimumDraws(steps: number) {
  return Math.ceil(steps / 5)
}

type Action = { action: string, draw?: number, viewport?: { width?: number } }

export function createWalkSampler(seed: number) {
  const draws: { count: number, index: number }[] = []
  const checkpoints: number[] = []
  const matches = new Set<number>()
  return {
    trace: { seed, draws, checkpoints },
    sample(count: number) {
      if (!Number.isInteger(count) || count < 2 || count > 10000 || draws.length >= 2000) return null
      const draw = draws.length + 1
      const index = sampleIndex(seed, draw, count)
      draws.push({ count, index })
      return { draw, count, index }
    },
    observe(event: Action) {
      const draw = event.draw
      if (event.action === 'click' && draw && Number.isInteger(draw) &&
          draw > 0 && draw <= draws.length && !matches.has(draw)) {
        matches.add(draw)
      } else {
        delete event.draw
      }
    },
    progress(actions: Action[]) {
      return {
        totalActions: actions.length,
        mobileActions: actions.filter(action => action.viewport?.width === 390).length,
        matchedDraws: matches.size,
        totalDraws: draws.length,
      }
    },
  }
}
