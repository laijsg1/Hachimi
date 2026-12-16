import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { OutboundError } from '../src/security/outbound-http.ts'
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

it('recovers body text after an unclosed head and an unsupported charset', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hachimi-public-html-'))
  try {
    const outbound = vi.fn()
    const read = createPublicPageReader(outbound, createVaultStore(directory, join(directory, 'missing.keys')), [])
    const source = 'https://www.iana.org/'
    const text = '可读内容 ' + randomBytes(6).toString('hex')
    for (const bodyTag of ['<body>', '']) {
      outbound.mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'text/html; charset="windows-1252+unknown"' },
        body: Buffer.from('<html><head><title>标题</title>' + bodyTag + '<main><svg><text>图形</text></svg>'
          + '<noscript>' + text + '</noscript></main></html>') })
      await expect(read(source)).resolves.toEqual({ source, title: '标题', text, truncated: false })
    }
    outbound.mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html><svg>图形</svg></html>') })
    await expect(read(source, 100)).rejects.toMatchObject({ status: 422, message: '页面没有可直接读取的文字，可使用浏览器检查动态内容' })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('rejects an invalid path before transport and returns target-free redirect guidance', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hachimi-public-address-'))
  try {
    const target = 'https://' + randomBytes(6).toString('hex') + '.org/private'
    const redirect = Object.assign(new OutboundError('outbound_redirect'), { message: target, location: target })
    const outbound = vi.fn().mockRejectedValue(redirect)
    const read = createPublicPageReader(outbound, createVaultStore(directory, join(directory, 'missing.keys')), [])
    await expect(read('https://www.iana.org/%E4%')).rejects.toMatchObject({ status: 400, message: '公开页面读取地址包含无效编码' })
    expect(outbound).not.toHaveBeenCalled()
    await expect(read('https://www.iana.org/')).rejects.toMatchObject({
      status: 502, message: '公开页面发生重定向，出于安全策略无法直接跟随，可使用浏览器检查该来源',
    })
    expect(outbound).toHaveBeenCalledTimes(1)
    outbound.mockRejectedValueOnce(new OutboundError('outbound_response_limit'))
    await expect(read('https://www.iana.org/large')).rejects.toMatchObject({
      status: 502, message: '公开页面内容超过直接读取上限，可使用浏览器检查该来源',
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
