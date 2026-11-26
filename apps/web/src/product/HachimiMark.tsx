import { Hexagon } from 'lucide-react'

export function HachimiMark({ className = '' }: { className?: string }) {
  return (
    <span className={'dot-mark ' + className} aria-hidden="true">
      <Hexagon />
      <span />
    </span>
  )
}
