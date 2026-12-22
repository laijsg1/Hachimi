// Mulberry32 with a one-based draw number. Use a dedicated public seed, never a proxy credential.
export function sampleIndex(seed: number, draw: number, count: number) {
  let t = (seed + Math.imul(draw, 0x6d2b79f5)) | 0
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return Math.floor(((t ^ (t >>> 14)) >>> 0) / 0x100000000 * count)
}

export function isNarrowViewport(viewport?: { width?: number }): boolean {
  return typeof viewport?.width === 'number' && Number.isInteger(viewport.width) && viewport.width > 0 && viewport.width <= 430
}

export function minimumDraws(steps: number): number {
  return Math.ceil(steps / 5)
}

export function minimumNarrowActions(steps: number): number {
  return steps >= 10 ? Math.ceil(steps * 0.3) : 0
}

export function minimumAssistantReplies(steps: number): number {
  return steps >= 30 ? 2 : 1
}

export function requiresZhScreenshot(steps: number): boolean {
  return steps >= 10
}

export function isBlockingHardError(error?: { kind?: string } | null): boolean {
  return Boolean(error) && error!.kind !== 'console_error'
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
        mobileActions: actions.filter(action => isNarrowViewport(action.viewport)).length,
        matchedDraws: matches.size,
        totalDraws: draws.length,
      }
    },
  }
}
