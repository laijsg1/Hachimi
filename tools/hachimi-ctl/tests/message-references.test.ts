import { messageSchema, messageV2Schema, primaryMessageResponseSchema, sessionSchema } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { gate, workbenchFixture } from './support/workbench.ts'

it('publishes the same reply summary over v2 HTTP and WebSocket and preserves the strict v1 wire format', async () => {
  const fixture = await workbenchFixture()
  try {
    await fixture.start({ steps: [gate('hold-worker')] })
    const v1 = await fixture.socket(1)
    const v2 = await fixture.socket(2)
    const source = await fixture.send('reference-source', 'Keep this source')
    const post = (body: object) => fixture.api('primary/messages', 'POST', body)
    const payload = { localId: 'reference-followup', text: 'Follow up', replyToMessageId: source.message.id }
    const response = await post(payload)
    expect(response.status).toBe(200)
    const { message } = primaryMessageResponseSchema.parse(await response.json())
    expect(message.replyTo).toMatchObject({ id: source.message.id, role: 'user', previewText: 'Keep this source' })
    await expect.poll(() => v2.frames.find((frame) => frame.type === 'message.created' && frame.message.id === message.id))
      .toMatchObject({ message })
    const { replyTo: _, ...legacy } = message
    await expect.poll(() => v1.frames.find((frame) => frame.type === 'message.created' && frame.message.id === message.id))
      .toMatchObject({ message: legacy })
    expect(v1.rawFrames.join('\n')).not.toContain('replyTo')
    expect(v1.invalid).toEqual([])
    expect(v2.invalid).toEqual([])
    expect(primaryMessageResponseSchema.parse(await (await post(payload)).json()).message).toEqual(message)
    for (const url of ['primary/messages?before_seq=' + (message.seq + 1), 'primary/messages?after_seq=' + (message.seq - 1)]) {
      const page = await (await fixture.api(url)).json()
      expect(messageV2Schema.array().parse(page.messages)).toContainEqual(message)
    }
    const { session, tailMessages } = await fixture.bootstrap()
    expect(tailMessages).toContainEqual(message)
    const legacyPage = await (await fixture.api('sessions/' + session.id + '/messages?after_seq=' + (message.seq - 1))).json()
    expect(messageSchema.array().parse(legacyPage.messages)).toContainEqual(legacy)

    const foreign = sessionSchema.parse(await (await fixture.api('sessions', 'POST', { title: 'Elsewhere' })).json())
    const outside = messageSchema.parse(await (await fixture.api('sessions/' + foreign.id + '/messages', 'POST',
      { localId: 'outside', text: 'Foreign source' })).json())
    const receipt = tailMessages.find(({ kind }) => kind === 'receipt')
    if (!receipt) throw new Error('Opening receipt expected')
    for (const invalid of [outside.id, receipt.id, 'missing']) {
      const rejected = await post({ localId: 'unauthorized', text: 'Rejected', replyToMessageId: invalid })
      expect(rejected.status).toBe(409)
      expect(await rejected.json()).toEqual({ error: 'invalid_reply_target' })
    }
    for (const replyToMessageId of [message.id, undefined]) {
      expect((await post({ ...payload, replyToMessageId })).status).toBe(409)
    }
    expect((await fixture.bootstrap()).tailMessages).toEqual(tailMessages)
  } finally {
    await fixture.close()
  }
}, 15000)
