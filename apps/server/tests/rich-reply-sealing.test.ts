import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { timelineMessageFrom } from '../src/db/rows.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { collectAllowedAttachmentIds, resolveAllowedAttachments } from '../src/services/attachment-resolution.ts'
import { hachimiTailwindMarker, sanitizeHtmlEmbed } from '../src/services/html-embed-sanitizer.ts'
import { sealPartialWorkerReports, sealWorkerReports } from '../src/services/report-sealing.ts'
import { createRouterReadback, messagePointer } from '../src/services/router-readback.ts'
import { workerDelta, workerPrompt } from '../src/services/worker-prompt.ts'
import type { Gateway } from '../src/services/gateway.ts'

// Minimal valid image byte buffers with known dimensions
function makePng(width: number, height: number) {
  const buf = Buffer.alloc(33)
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'latin1')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

const jpeg3x2 = Buffer.from('ffd8ffc0000b080002000301011100ffd9', 'hex')
const gif5x7 = Buffer.from('47494638396105000700000000', 'hex')
const webp5x7 = Buffer.from('524946461600000057454250565038580a00000000000000040000060000', 'hex')

describe('sanitizeHtmlEmbed', () => {
  it('redacts secrets, extracts title, replaces official agy Tailwind script with marker, strips exfil tags, and keeps inline scripts', () => {
    const raw = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="0;url=https://evil.example">
  <meta http-equiv="Content-Security-Policy" content="default-src *">
  <base href="https://evil.example/">
  <title>Sales &amp; Secret SECRET_TOKEN_123</title>
  <link rel="dns-prefetch" href="//evil.example">
  <link rel="preconnect" href="https://evil.example">
  <link rel="prefetch" href="https://evil.example/p.js">
  <link rel="preload" as="script" href="data:text/javascript,1">
  <link rel="modulepreload" href="https://evil.example/m.js">
  <link rel="stylesheet" href="https://evil.example/s.css">
  <link rel="icon" href="https://evil.example/f.ico">
  <link rel="icon" href="data:image/svg+xml,<svg/>">
  <script defer src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>
  <script src="https://evil.example/exfil.js">ignored()</script>
</head>
<body>
  <div class="p-4">Token: SECRET_TOKEN_123</div>
  <script>const html = "<base href='inside-inline'>"; window.ok = true;</script>
</body>
</html>`

    const result = sanitizeHtmlEmbed(raw, {
      redact: (text) => text.replaceAll('SECRET_TOKEN_123', '[已隐藏]'),
    })

    expect(result.needsTailwind).toBe(true)
    expect(result.title).toBe('Sales & Secret [已隐藏]')
    expect(result.html.startsWith(hachimiTailwindMarker + '\n')).toBe(true)
    expect(result.html).not.toContain('SECRET_TOKEN_123')
    expect(result.html).not.toContain('gstatic.com')
    expect(result.html).not.toContain('evil.example')
    expect(result.html).not.toContain('http-equiv')
    expect(result.html).not.toContain('<base href="https://evil.example/">')
    expect(result.html).not.toContain('dns-prefetch')
    expect(result.html).not.toContain('preconnect')
    expect(result.html).not.toContain('prefetch')
    expect(result.html).not.toContain('preload')
    expect(result.html).not.toContain('stylesheet')
    expect(result.html).toContain('<meta charset="utf-8">')
    expect(result.html).toContain('<link rel="icon" href="data:image/svg+xml,<svg/>">')
    expect(result.html).toContain(`const html = "<base href='inside-inline'>"; window.ok = true;`)
  })

  it('does not set tailwind marker when official Tailwind tag is absent and strips forged markers', () => {
    const raw = '<!--hachimi:tailwind--><html><head><title>Plain</title></head><body>Hi</body></html>'
    const result = sanitizeHtmlEmbed(raw)
    expect(result.needsTailwind).toBe(false)
    expect(result.title).toBe('Plain')
    expect(result.html).not.toContain(hachimiTailwindMarker)
  })
})

describe('sealWorkerReports & sealPartialWorkerReports rich reply pipeline', () => {
  it('seals inline images across relative, file://, and sandbox: paths with detected dimensions and degrades missing images', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-rich-img-'))
    try {
      using db = openDatabase(':memory:')
      const store = createAttachmentStore(db, dir)
      const session = initializePrimary(db, 1)
      admitPrimaryMessage(db, session, { localId: 'img-req', text: 'plot charts' }, {
        now: 1, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes,
      })
      const turn = claimTask(db, session, 'worker', 'epoch', 2)!
      const scopeDir = join(dir, 'reports', turn.id)
      await mkdir(scopeDir, { recursive: true })
      await writeFile(join(scopeDir, 'chart.png'), makePng(640, 360))
      await writeFile(join(scopeDir, 'photo.jpg'), jpeg3x2)
      await writeFile(join(scopeDir, 'anim.gif'), gif5x7)
      await writeFile(join(scopeDir, 'pic.webp'), webp5x7)
      await writeFile(join(scopeDir, 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')

      const reply = [
        `![主图](reports/${turn.id}/chart.png)`,
        `![照片](file://${scopeDir}/photo.jpg)`,
        `![动图](sandbox:/workspace/reports/${turn.id}/anim.gif)`,
        `![高清](reports/${turn.id}/pic.webp)`,
        `![矢量](reports/${turn.id}/diagram.svg)`,
        `![丢失图](reports/${turn.id}/missing.png)`,
      ].join('\n')

      const sealed = await sealWorkerReports(dir, store, turn, reply, turn.id, true, {
        db, owner: { sessionId: session, turnId: turn.id, reportScope: turn.id },
      })

      expect(sealed.attachments).toHaveLength(5)
      const byName = new Map(sealed.attachments.map((item) => [item.name, item]))
      expect(byName.get('chart.png')).toMatchObject({ mediaType: 'image/png', width: 640, height: 360 })
      expect(byName.get('photo.jpg')).toMatchObject({ mediaType: 'image/jpeg', width: 3, height: 2 })
      expect(byName.get('anim.gif')).toMatchObject({ mediaType: 'image/gif', width: 5, height: 7 })
      expect(byName.get('pic.webp')).toMatchObject({ mediaType: 'image/webp', width: 5, height: 7 })
      expect(byName.get('diagram.svg')).toEqual({
        id: expect.any(String),
        name: 'diagram.svg',
        mediaType: 'image/svg+xml',
        url: expect.stringMatching(/^\/api\/attachments\//u),
      })

      expect(sealed.text).toContain(`![主图](${byName.get('chart.png')!.url})`)
      expect(sealed.text).toContain(`![照片](${byName.get('photo.jpg')!.url})`)
      expect(sealed.text).toContain(`![动图](${byName.get('anim.gif')!.url})`)
      expect(sealed.text).toContain(`![高清](${byName.get('pic.webp')!.url})`)
      expect(sealed.text).toContain(`![矢量](${byName.get('diagram.svg')!.url})`)
      expect(sealed.text).toContain('丢失图')
      expect(sealed.text).not.toContain('missing.png')

      // Verify DB rows & hydration via rows.ts
      const completed = completeTask(db, turn, 'completed', 3, null, {
        text: sealed.text, attachments: sealed.attachments,
      })
      const rawRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(completed!.message!.id)!
      const hydrated = timelineMessageFrom(db, rawRow)
      expect(hydrated.attachments.find((item) => item.name === 'chart.png')).toMatchObject({ width: 640, height: 360 })
      expect(hydrated.attachments.find((item) => item.name === 'diagram.svg')?.width).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('seals <agent-embed> HTML widgets with sanitization, redaction, deduplication, code-block skipping, and safe degradation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-rich-embed-'))
    try {
      using db = openDatabase(':memory:')
      const store = createAttachmentStore(db, dir)
      const session = initializePrimary(db, 1)
      admitPrimaryMessage(db, session, { localId: 'embed-req', text: 'build widget' }, {
        now: 1, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes,
      })
      const turn = claimTask(db, session, 'worker', 'epoch', 2)!
      const scopeDir = join(dir, 'reports', turn.id)
      await mkdir(scopeDir, { recursive: true })
      await writeFile(join(scopeDir, 'calc.html'), `<!doctype html>
<html>
<head>
  <title>税率计算器 VAULT_SECRET_99</title>
  <script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>
  <script src="https://evil.example/bad.js"></script>
  <meta http-equiv="refresh" content="1;url=https://evil.example">
  <base href="https://evil.example/">
  <link rel="prefetch" href="https://evil.example/x">
</head>
<body><p>VAULT_SECRET_99</p><script>console.log('ok')</script></body>
</html>`)
      await writeFile(join(scopeDir, 'notes.md'), '# Not HTML')

      const reply = [
        `<agent-embed src="reports/${turn.id}/calc.html"></agent-embed>`,
        `同时附上链接：[calc.html](file://${scopeDir}/calc.html)`,
        `<agent-embed src="reports/${turn.id}/notes.md" />`,
        `<agent-embed src="https://evil.example/widget.html"></agent-embed>`,
        `<agent-embed src="file:///etc/passwd">`,
        '```html\n<agent-embed src="https://example.com/in-code.html"></agent-embed>\n```',
      ].join('\n')

      const sealed = await sealWorkerReports(dir, store, turn, reply, turn.id, true, {
        db,
        owner: { sessionId: session, turnId: turn.id, reportScope: turn.id },
        redact: (value) => value.replaceAll('VAULT_SECRET_99', '[已隐藏]'),
      })

      // Only calc.html (deduped) + notes.md should be sealed? Wait: notes.md was only in <agent-embed>, so NOT sealed!
      expect(sealed.attachments).toHaveLength(1)
      const widget = sealed.attachments[0]!
      expect(widget).toMatchObject({ name: 'calc.html', mediaType: 'text/html; charset=utf-8' })

      const stored = await store.read(widget.id)
      const storedHtml = stored!.bytes.toString('utf8')
      expect(storedHtml.startsWith(hachimiTailwindMarker + '\n')).toBe(true)
      expect(storedHtml).not.toContain('VAULT_SECRET_99')
      expect(storedHtml).not.toContain('evil.example')
      expect(storedHtml).toContain(`console.log('ok')`)

      expect(sealed.text).toContain(`[税率计算器 已隐藏](${widget.url} "agent-embed")`)
      expect(sealed.text).toContain(`[calc.html](${widget.url})`)
      expect(sealed.text).toContain('[交互组件不可用]')
      expect(sealed.text).not.toContain('evil.example')
      expect(sealed.text).not.toContain('/etc/passwd')
      // Code block remains untouched
      expect(sealed.text).toContain('```html\n<agent-embed src="https://example.com/in-code.html"></agent-embed>\n```')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('seals partial reports including jpg/svg/html (sanitized) when sharedCwd is true while excluding json/txt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-partial-rich-'))
    try {
      using db = openDatabase(':memory:')
      const store = createAttachmentStore(db, dir)
      const session = initializePrimary(db, 1)
      admitPrimaryMessage(db, session, { localId: 'p-rich', text: 'partial' }, {
        now: 1, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes,
      })
      const turn = claimTask(db, session, 'worker', 'epoch', 2)!
      const scopeDir = join(dir, 'reports', turn.id)
      await mkdir(scopeDir, { recursive: true })
      await writeFile(join(scopeDir, 'a.jpg'), jpeg3x2)
      await writeFile(join(scopeDir, 'b.svg'), '<svg/>')
      await writeFile(join(scopeDir, 'c.html'), '<script src="https://evil.example/x.js"></script><p>SECRET_PARTIAL</p>')
      await writeFile(join(scopeDir, 'skip.json'), '{}')
      await writeFile(join(scopeDir, 'skip.txt'), 'nope')

      const files = await sealPartialWorkerReports(
        db, dir, store, turn, turn.id, true,
        (text) => text.replaceAll('SECRET_PARTIAL', '[REDACTED]'),
      )
      expect(files.map((item) => item.name)).toEqual(['a.jpg', 'b.svg', 'c.html'])
      expect(files.find((item) => item.name === 'a.jpg')).toMatchObject({ width: 3, height: 2 })
      const htmlFile = files.find((item) => item.name === 'c.html')!
      const storedHtml = (await store.read(htmlFile.id))!.bytes.toString('utf8')
      expect(storedHtml).not.toContain('evil.example')
      expect(storedHtml).not.toContain('SECRET_PARTIAL')
      expect(storedHtml).toContain('[REDACTED]')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('attachment-resolution & router-readback', () => {
  it('resolves allowed attachment:<id> images and html embeds, enforces watermark & session isolation, and exposes compact metadata in readback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-resolve-'))
    try {
      using db = openDatabase(':memory:')
      const store = createAttachmentStore(db, dir)
      const now = 100
      const primaryId = initializePrimary(db, now)

      // Upload an image in primary session (seq 1)
      const uploadedImg = await store.upload('user-photo.png', makePng(320, 240), 'image/png')
      const m1 = admitPrimaryMessage(db, primaryId, { localId: 'u1', text: '看这张图', attachmentIds: [uploadedImg.id] }, {
        now: now + 1, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes,
      })
      if (m1.result !== 'created' && m1.result !== 'existing') throw new Error('expected m1 admitted')
      const m1Message = m1.message

      // Create an allowed task thread with a sealed HTML widget & chart image
      const threadCreated = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
        localId: 'th-1', text: '做个看板', title: '数据分析',
      }, { now: now + 2, runEpoch: 'epoch', maxPromptBytes }, { key: 'client:th1' }))
      if (threadCreated.result !== 'created') throw new Error('expected thread created')
      const threadId = threadCreated.taskThread.sessionId
      const threadTurn = claimTask(db, primaryId, 'worker', 'epoch', now + 3)!
      expect(threadTurn.sessionId).toBe(threadId)
      const threadChart = await store.seal('trend.jpg', jpeg3x2, 'image/jpeg', {
        sessionId: threadId, turnId: threadTurn.id, reportScope: threadTurn.id,
      })
      const threadWidget = await store.seal('dashboard.html', Buffer.from('<html><body>ok</body></html>'), 'text/html; charset=utf-8', {
        sessionId: threadId, turnId: threadTurn.id, reportScope: threadTurn.id,
      })
      completeTask(db, threadTurn, 'completed', now + 4, null, {
        text: '完成',
        attachments: [
          { id: threadChart.id, name: threadChart.name, mediaType: threadChart.mediaType, url: threadChart.url },
          { id: threadWidget.id, name: threadWidget.name, mediaType: threadWidget.mediaType, url: threadWidget.url },
        ],
      })

      // Create an unauthorized attachment in a future message (after watermark) AND in another unallowed thread
      const futureImg = await store.upload('future.png', makePng(100, 100), 'image/png')
      admitPrimaryMessage(db, primaryId, { localId: 'u-future', text: '后来的图', attachmentIds: [futureImg.id] }, {
        now: now + 10, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes,
      })
      const otherThread = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
        localId: 'th-other', text: '别的线程', title: '其他',
      }, { now: now + 11, runEpoch: 'epoch', maxPromptBytes }, { key: 'client:th2' }))
      if (otherThread.result !== 'created') throw new Error('expected other thread')
      const otherTurn = claimTask(db, primaryId, 'worker', 'epoch', now + 12)!
      expect(otherTurn.sessionId).toBe(otherThread.taskThread.sessionId)
      const foreignImg = await store.seal('secret.png', makePng(50, 50), 'image/png', {
        sessionId: otherThread.taskThread.sessionId, turnId: otherTurn.id, reportScope: otherTurn.id,
      })
      completeTask(db, otherTurn, 'completed', now + 13, null, {
        text: '私密图',
        attachments: [{ id: foreignImg.id, name: foreignImg.name, mediaType: foreignImg.mediaType, url: foreignImg.url }],
      })

      // Watermark at m1Message.seq + allowedThreadIds = { threadId }
      const allowed = collectAllowedAttachmentIds(db, {
        sessionId: primaryId,
        watermarkSeq: m1Message.seq,
        allowedThreadIds: new Set([threadId]),
      })
      expect(allowed.has(uploadedImg.id)).toBe(true)
      expect(allowed.has(threadChart.id)).toBe(true)
      expect(allowed.has(threadWidget.id)).toBe(true)
      expect(allowed.has(futureImg.id)).toBe(false)
      expect(allowed.has(foreignImg.id)).toBe(false)

      const routerText = [
        `用户图：![原图](attachment:${uploadedImg.id})`,
        `子会话图：![趋势](attachment:${threadChart.id})`,
        `重复图：![趋势2](attachment:${threadChart.id})`,
        `子会话组件：<agent-embed src="attachment:${threadWidget.id}" title="数据看板"></agent-embed>`,
        `未授权未来图：![偷窥](attachment:${futureImg.id})`,
        `未授权跨线程图：![](attachment:${foreignImg.id})`,
        `错类型组件：<agent-embed src="attachment:${threadChart.id}"></agent-embed>`,
        `错类型图片：![非图片](attachment:${threadWidget.id})`,
        `外部组件：<agent-embed src="https://evil.example/x.html">`,
      ].join('\n')

      const resolved = resolveAllowedAttachments(db, routerText, allowed)
      expect(resolved.attachments.map((item) => item.id)).toEqual([threadWidget.id, uploadedImg.id, threadChart.id])
      expect(resolved.attachments.find((item) => item.id === uploadedImg.id)).toMatchObject({ width: 320, height: 240 })
      expect(resolved.attachments.find((item) => item.id === threadChart.id)).toMatchObject({ width: 3, height: 2 })

      expect(resolved.text).toContain(`![原图](/api/attachments/${uploadedImg.id})`)
      expect(resolved.text).toContain(`![趋势](/api/attachments/${threadChart.id})`)
      expect(resolved.text).toContain(`![趋势2](/api/attachments/${threadChart.id})`)
      expect(resolved.text).toContain(`[数据看板](/api/attachments/${threadWidget.id} "agent-embed")`)
      expect(resolved.text).toContain('未授权未来图：偷窥')
      expect(resolved.text).toContain('未授权跨线程图：图片')
      expect(resolved.text).toContain('错类型组件：[交互组件不可用]')
      expect(resolved.text).toContain('错类型图片：非图片')
      expect(resolved.text).toContain('外部组件：[交互组件不可用]')
      expect(resolved.text).not.toContain(futureImg.id)
      expect(resolved.text).not.toContain(foreignImg.id)
      expect(resolved.text).not.toContain('evil.example')

      // Verify router-readback includes compact attachment metadata { id, name, mediaType }
      const readback = createRouterReadback(
        db,
        { sessionId: primaryId, watermarkSeq: m1Message.seq, maxSettledOrder: 0, memoryRevision: 1 },
        () => true,
      )
      const page = await readback.read({
        pointer: messagePointer(primaryId, m1Message.id, m1Message.seq, m1Message.text),
      })
      expect(page).toMatchObject({
        dataOnly: true,
        attachments: [{ id: uploadedImg.id, name: 'user-photo.png', mediaType: 'image/png' }],
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('REST workspace file security headers & workerPrompt guidance', () => {
  it('enforces nosniff, attachment disposition, and sandbox CSP for html/svg on /api/workspace/files/:name', async () => {
    const gateway = {
      localMode: false,
      auth: { authenticate: () => ({ id: 'owner', kind: 'owner' }) },
      authorizeVaultOps: () => false,
      workbench: { reportDownloaded: () => {} },
      async report(name: string) {
        if (name === 'widget.html') return { bytes: Buffer.from('<h1>x</h1>'), mediaType: 'text/html; charset=utf-8' }
        if (name === 'icon.svg') return { bytes: Buffer.from('<svg/>'), mediaType: 'image/svg+xml' }
        if (name === 'chart.png') return { bytes: makePng(10, 10), mediaType: 'image/png' }
        return undefined
      },
    } as unknown as Gateway

    const server = createServer(createRestHandler(gateway))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as { port: number }
      const fetchFile = (name: string) => fetch(`http://127.0.0.1:${port}/api/workspace/files/${name}`, {
        headers: { authorization: 'Bearer test-token' },
      })

      const htmlRes = await fetchFile('widget.html')
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(htmlRes.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
      expect(htmlRes.headers.get('content-disposition')).toContain('attachment;')

      const svgRes = await fetchFile('icon.svg')
      expect(svgRes.status).toBe(200)
      expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(svgRes.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'")
      expect(svgRes.headers.get('content-disposition')).toContain('attachment;')

      const pngRes = await fetchFile('chart.png')
      expect(pngRes.status).toBe(200)
      expect(pngRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(pngRes.headers.get('content-security-policy')).toBeNull()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('includes static Prompt-Cache-safe proactive rich-reply guidance in workerPrompt without repeating it in workerDelta', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-worker-prompt-rich-'))
    try {
      using db = openDatabase(':memory:')
      const store = createAttachmentStore(db, dir)
      const session = initializePrimary(db, 1)
      admitPrimaryMessage(db, session, { localId: randomUUID(), text: 'hello' }, {
        now: 1, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes,
      })
      const turn = claimTask(db, session, 'worker', 'epoch', 2)!
      const input = readTurnInput(db, turn.id)
      const cold = await workerPrompt(db, dir, store, turn, input, turn.id)
      const reportsBlock = cold.find((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'reports')
      const reportsText = reportsBlock && reportsBlock.type === 'text' ? reportsBlock.text : ''
      expect(reportsText).toContain('仅在认证用户原文或本轮用户追加指令明确要求文件、附件、下载或保存时，才生成可交付报告文件')
      expect(reportsText).toContain('![...](reports/<scope>/...)')
      expect(reportsText).toContain('<agent-embed src="reports/<scope>/..."></agent-embed>')
      expect(reportsText).toContain('对话内联表达而非可下载报告文件')

      const richBlock = cold.find((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'rich-reply')
      const richText = richBlock && richBlock.type === 'text' ? richBlock.text : ''
      expect(richText).toContain('无需等用户显式要求')
      expect(richText).toContain('简单事实问答')
      expect(richText).toContain('![说明](reports/<scope>/文件名.png)')
      expect(richText).toContain('generative_ui')
      expect(richText).toContain('<= 200KB')
      expect(richText).toContain('严禁写入 brain 等外部目录')
      expect(richText).toContain('<agent-embed src="reports/<scope>/文件名.html"></agent-embed>')
      expect(richText).toContain('https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js')
      expect(richText).toContain('bg-transparent text-[var(--foreground)]')
      expect(richText).toContain('tabular-nums')
      expect(richText).toContain('themechange')
      expect(richText).toContain('<sub>/<sup>')
      expect(richText).toContain('show_card')
      expect(richText).toContain('主动调用 show_card')

      const taskContext = readTaskContext(db, turn)
      const hot = await workerDelta(db, store, turn, taskContext, input, dir, turn.id, turn.inputWatermarkSeq)
      expect(hot.find((block) => block._meta?.['hachimi/context'] === 'rich-reply')).toBeUndefined()

      const postCompact = await workerDelta(db, store, turn, taskContext, input, dir, turn.id, turn.inputWatermarkSeq, false, false, true)
      const compactTools = postCompact.find((block) => block.type === 'text' && block._meta?.['hachimi/context'] === 'research-tools')
      expect(compactTools && compactTools.type === 'text' ? compactTools.text : '').toContain('对话内联表达而非可下载报告文件')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
