import { createHash } from 'node:crypto'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { QrCode } from '../src/framework/components/QrCode.tsx'
import { qrMatrix } from '../src/framework/components/qr-matrix.ts'

test.each([
  ['HELLO WORLD', 21, '4c1240bbfb84568fca60ed756358070c8a58cda10a44492afe598922fc3a385b'],
  ['hachimi-pair-v1:ZXhhbXBsZQ', 25, '85712fc676f8d86ac43ab9ee2432f8b1285cb03db3371c78937b8d4a1571b86b'],
  ['手机扫码', 21, '5078481bb833678d745fa111c03bdb84286fd7815ec916669493feb2b07e2484'],
  ['a'.repeat(500), 85, '7b6d9a8de5559ff2a4df1ecf475e3c3f613aefce0ea5e66d7c4eecf40e06e0a9'],
  ['x'.repeat(2048), 169, '5883cfb226bc93ab357fa33f760b2d3e427d496508a3e0ba5bd5e8eda580267f'],
] as const)('matches the QR Model 2 medium correction reference for size %s', (value, size, digest) => {
  const matrix = qrMatrix(value)
  expect(matrix).toHaveLength(size)
  expect(matrix.every((row) => row.length === size && row.every((bit) => bit === 0 || bit === 1))).toBe(true)
  expect(createHash('sha256').update(Uint8Array.from(matrix.flat())).digest('hex')).toBe(digest)
})

test('renders a high-contrast SVG with a four-module quiet zone and the exact encoded matrix', () => {
  const value = 'HELLO WORLD'
  const svg = renderToStaticMarkup(createElement(QrCode, { value, label: '配对二维码' }))
  expect(svg).toContain('role="img" aria-label="配对二维码"')
  expect(svg).toContain('viewBox="0 0 29 29" shape-rendering="crispEdges"')
  expect(svg).toContain('<rect width="29" height="29" fill="#fff"></rect>')
  const path = /<path d="([^"]+)" fill="#000"><\/path>/u.exec(svg)?.[1] ?? ''
  const modules = Array.from({ length: 29 }, () => Array<number>(29).fill(0))
  for (const match of path.matchAll(/M(\d+) (\d+)h(\d+)v1H\d+z/gu)) {
    const [x, y, length] = match.slice(1).map(Number) as [number, number, number]
    modules[y]!.fill(1, x, x + length)
  }
  const inner = modules.slice(4, -4).map((row) => row.slice(4, -4))
  expect(inner).toEqual(qrMatrix(value))
  expect(modules.flat().filter(Boolean)).toHaveLength(inner.flat().filter(Boolean).length)
})
