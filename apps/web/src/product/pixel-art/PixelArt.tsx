import type { CSSProperties } from 'react'

const scenes = '/pixels/scenes.svg'
const cats = '/pixels/cats.svg'
const activity = '/pixels/activity.svg'

type Sprite = {
  sheet: string
  width: number
  height: number
  frames: string[]
  duration?: number
}

const sprites = {
  moon: { sheet: '/favicon.svg', width: 24, height: 24, frames: ['moon', 'moon', 'moon', 'moon', 'moon-glint', 'moon'], duration: 5.4 },
  window: { sheet: scenes, width: 32, height: 34, frames: ['window'] },
  crescent: { sheet: scenes, width: 32, height: 34, frames: ['crescent'] },
  tree: { sheet: scenes, width: 32, height: 34, frames: ['tree'] },
  launcher: { sheet: cats, width: 20, height: 18, frames: ['launcher'] },
  sitting: { sheet: cats, width: 20, height: 24, frames: ['sitting'] },
  focus: { sheet: cats, width: 24, height: 25, frames: ['focus'] },
  reading: { sheet: cats, width: 26, height: 22, frames: ['reading'] },
  box: { sheet: cats, width: 26, height: 21, frames: ['box'] },
  coffee: { sheet: cats, width: 27, height: 24, frames: ['coffee'] },
  notebook: { sheet: cats, width: 26, height: 22, frames: ['notebook'] },
  book: { sheet: cats, width: 25, height: 20, frames: ['book'] },
  mug: { sheet: cats, width: 23, height: 28, frames: ['mug'] },
  paw: { sheet: cats, width: 24, height: 21, frames: ['paw'] },
  sleep: { sheet: activity, width: 28, height: 23, frames: ['sleep-0', 'sleep-0', 'sleep-1', 'sleep-2', 'sleep-1', 'sleep-0'], duration: 3.6 },
  working: { sheet: activity, width: 26, height: 23, frames: ['laptop', 'keystroke', 'type-spark', 'laptop', 'keystroke', 'laptop'], duration: 1.8 },
  reminder: { sheet: activity, width: 22, height: 18, frames: ['bell-rest', 'bell-ring', 'bell-tilt', 'bell-ring', 'bell-rest'], duration: 3.2 },
  thought: { sheet: activity, width: 32, height: 26, frames: ['thought-0', 'thought-1', 'thought-2', 'thought-3'], duration: 2.4 },
  running: { sheet: activity, width: 27, height: 19, frames: ['run-0', 'run-3', 'run-1', 'run-0', 'run-2', 'run-3'], duration: 0.7 },
  loading: { sheet: activity, width: 16, height: 16, frames: Array.from({ length: 8 }, (_, i) => 'load-' + i), duration: 1 },
  sync: { sheet: activity, width: 16, height: 16, frames: Array.from({ length: 6 }, (_, i) => 'sync-' + i), duration: 1.5 },
} satisfies Record<string, Sprite>

export function PixelArt({ name, scale = 1 }: { name: keyof typeof sprites; scale?: number }) {
  const { sheet, width, height, frames, duration }: Sprite = sprites[name]
  const timing = duration ? {
    '--pixel-duration': duration + 's',
    '--pixel-frames': frames.length,
    '--pixel-travel': -frames.length * 100 + '%',
  } as CSSProperties : undefined
  return (
    <svg data-pixel={name} className="pixel-art" style={{ width: width * scale, height: height * scale }}
      viewBox={`0 0 ${width} ${height}`} shapeRendering="crispEdges" aria-hidden="true" focusable="false">
      <g className={duration ? 'pixel-strip' : undefined} style={timing}>
        {frames.map((frame, index) => <use key={index} href={sheet + '#' + frame} x={index * width} />)}
      </g>
    </svg>
  )
}

export function PixelEmpty({ name, children }: { name: 'box' | 'focus' | 'sleep'; children: string }) {
  return <p className="pixel-empty text-sm text-muted-foreground"><PixelArt name={name} scale={2} />{children}</p>
}
