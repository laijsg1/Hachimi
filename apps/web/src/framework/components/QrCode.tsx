import { useMemo } from 'react'
import { qrMatrix } from './qr-matrix.ts'

function qrPath(matrix: number[][]) {
  return matrix.flatMap((row, y) => {
    const paths: string[] = []
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue
      const start = x
      while (row[x + 1]) x++
      paths.push('M' + (start + 4) + ' ' + (y + 4) + 'h' + (x - start + 1) + 'v1H' + (start + 4) + 'z')
    }
    return paths
  }).join('')
}

export function QrCode({ value, label }: { value: string; label: string }) {
  const { size, path } = useMemo(() => {
    const matrix = qrMatrix(value)
    return { size: matrix.length + 8, path: qrPath(matrix) }
  }, [value])
  return (
    <svg role="img" aria-label={label} width={240} height={240} viewBox={'0 0 ' + size + ' ' + size}
      shapeRendering="crispEdges" className="mx-auto block h-auto max-w-full">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  )
}
