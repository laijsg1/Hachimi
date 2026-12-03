import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createPublicPageReader } from '../src/services/public-page-reader.ts'

it('reads public HTML as text, scrubs secrets, and signals when a browser is needed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hachimi-public-reader-'))
  const secret = randomBytes(24).toString('base64url')
  const heading = 'Current news ' + randomBytes(6).toString('hex')
  const outbound = vi.fn(async () => ({
    status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(
      '<html><head><title>Update &amp; notes</title></head><body><main><h1>' + heading
      + '</h1><p>Details <strong>here</strong>. ' + secret + '</p><script>script-only text</script>'
      + '<style>style-only text</style><template>template-only text</template></main></body></html>'),
  }))
  try {
    const read = createPublicPageReader(outbound, createVaultStore(directory, join(directory, 'missing.keys')), [secret])
    const signal = new AbortController().signal
    const source = 'https://www.iana.org/domains/reserved?lang=en'
    await expect(read(source + '#section', undefined, signal)).resolves.toEqual({
      source, title: 'Update & notes', text: heading + '\nDetails here. [已隐藏]', truncated: false,
    })
    expect(outbound).toHaveBeenCalledWith(source, expect.objectContaining({ signal }))
    await expect(read(source + '&token=' + secret)).rejects.toThrow('不能包含凭据')
    expect(outbound).toHaveBeenCalledTimes(1)
    outbound.mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'application/pdf' }, body: Buffer.from('%PDF') })
    await expect(read(source)).rejects.toThrow('可使用浏览器')
    const full = '中文'.repeat(10_000) + heading
    outbound.mockResolvedValue({ status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from(full) })
    const clipped = await read(source)
    expect(clipped.truncated).toBe(true)
    expect(clipped.text).not.toContain('�')
    expect(Buffer.byteLength(clipped.text)).toBeLessThanOrEqual(48 * 1024)
    expect(clipped.nextOffsetBytes).toBe(Buffer.byteLength(clipped.text))
    await expect(read(source, 1)).rejects.toThrow('nextOffsetBytes')
    const rest = await read(source, clipped.nextOffsetBytes)
    expect(rest.truncated).toBe(false)
    expect(rest.nextOffsetBytes).toBeUndefined()
    expect(clipped.text + rest.text).toBe(full)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
