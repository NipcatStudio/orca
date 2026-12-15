import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ChannelType, MessageFlags, MessageFlagsBitField } from 'discord.js'
import { describe } from '../src/media.ts'
import { parseMessage } from '../src/messages.ts'
import { setup } from './inbox-fixture.ts'

// 20 ms of mono silence encoded with libopus in an Ogg container.
const silence = Buffer.from(
  'T2dnUwACAAAAAAAAAABiDqUMAAAAABPR5eMBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAGIOpQwBAAAAX1GoWAE+T3B1c1RhZ3MNAAAATGF2ZjYzLjE2LjEwMAEAAAAdAAAAZW5jb2Rlcj1MYXZjNjMuMjQuMTAwIGxpYm9wdXNPZ2dTAAT4BAAAAAAAAGIOpQwCAAAAVy1uSgIDA/j//vj//g==',
  'base64'
)
const voice = {
  id: '1',
  name: 'voice-message.ogg',
  contentType: 'audio/ogg; codecs=opus',
  url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg',
  size: silence.length
}

test('a voice-only forum reply survives the host base64 round trip as an Item file', async (t) => {
  const { a, message, deliveries, stored } = await setup(t)
  const forum = {
    guildId: 'guild',
    channelId: '123',
    channel: {
      type: ChannelType.PublicThread,
      messages: message().channel.messages,
      isThread: () => true,
      parentId: 'forum',
      name: 'Question'
    }
  }
  await a.inbox.receive(message(forum))
  a.inbox.files.request = async () =>
    new Response(silence, { headers: { 'content-type': 'Audio/Ogg; codecs="opus"' } })
  const reply = {
    ...message({ ...forum, id: '124', content: '', attachments: [voice] }),
    flags: new MessageFlagsBitField(MessageFlags.IsVoiceMessage)
  }
  await a.inbox.receive(reply)
  assert.deepEqual(stored, [
    { name: 'voice-message.ogg', mimeType: 'audio/ogg', bytes: silence.toString('base64') }
  ])
  assert.equal(deliveries[1].itemUid, 'item')
  assert.deepEqual(deliveries[1].imagePaths, [])
  assert.equal(deliveries[1].text, '[file: voice-message.ogg]\n@stored/voice-message.ogg')
  await a.inbox.receive(
    message({ ...forum, id: '126', content: 'x'.repeat(8000), attachments: [voice] })
  )
  assert.ok(String(deliveries[2].text).endsWith('\n@stored/voice-message.ogg'))
  await a.inbox.receive(
    message({
      id: '125',
      content: '',
      attachments: [{ ...voice, name: 'memo 1.opus', contentType: null }]
    })
  )
  assert.equal(deliveries[3].prompt, '[file: memo 1.opus]\n@"stored/memo 1.opus"')
})

test('audio extensions and MIME aliases must agree even for voice messages', async () => {
  for (const [name, contentType, expected] of [
    ['memo.OGG', 'application/octet-stream', 'audio/ogg'],
    ['memo.opus', 'audio/opus', 'audio/ogg'],
    ['memo.mp3', 'audio/mp3', 'audio/mpeg'],
    ['memo.m4a', 'audio/x-m4a', 'audio/mp4'],
    ['memo.wav', 'audio/x-wav', 'audio/wav'],
    ['memo.webm', 'audio/webm; codecs=opus', 'audio/webm']
  ]) {
    const file = describe({ ...voice, name, contentType }, 'a', 'a')
    assert.equal(file.reason, undefined, name)
    assert.equal(file.mimeType, expected)
  }
  for (const patch of [
    { name: 'voice.ogg.exe' },
    { name: 'voice.ogg.exe', contentType: null },
    { name: 'voice.exe.ogg' },
    { name: '../voice.ogg' },
    { name: 'voice.wav' },
    { contentType: 'text/html' },
    { contentType: 'audio/unknown' }
  ]) {
    const msg = {
      id: 'a',
      flags: MessageFlags.IsVoiceMessage,
      attachments: [{ ...voice, ...patch }]
    }
    const parsed = await parseMessage(msg)
    assert.match(parsed.text, /\(unsupported type\)$/)
    assert.deepEqual(parsed.media, [])
  }
})

test('a truncated or spoofed voice download never becomes a host attachment', async (t) => {
  const { a, message, stored, deliveries } = await setup(t)
  const corrupt = Buffer.from(silence)
  corrupt[corrupt.length - 1] ^= 1
  for (const response of [
    new Response(silence.subarray(0, -1)),
    new Response(corrupt),
    new Response('<html>', { headers: { 'content-type': 'audio/ogg' } }),
    new Response(silence, { headers: { 'content-type': 'audio/mpeg' } })
  ]) {
    a.inbox.files.request = async () => response
    await a.inbox.receive(
      message({ id: String(deliveries.length + 1), content: 'keep', attachments: [voice] })
    )
    assert.equal(
      deliveries.at(-1)?.prompt,
      'keep\n[file: voice-message.ogg]\n[unavailable: voice-message.ogg]'
    )
  }
  assert.deepEqual(stored, [])
})

test('the 25 MiB audio cap applies to metadata, response length and streamed bytes', async (t) => {
  const { a } = await setup(t)
  const limit = 25 * 1024 * 1024
  const file = describe({ ...voice, size: limit }, 'a', 'a')
  assert.equal(file.reason, undefined)
  const parsed = await parseMessage({ id: 'a', attachments: [{ ...voice, size: limit + 1 }] })
  assert.equal(parsed.text, '[file: voice-message.ogg] (over 25 MiB)')
  assert.deepEqual(parsed.media, [])
  a.inbox.files.request = async () =>
    new Response(silence, {
      headers: { 'content-length': String(limit + 1) }
    })
  assert.equal(await a.inbox.bytes(file), null)
  let chunks = 0
  const chunk = new Uint8Array(1024 * 1024)
  a.inbox.files.request = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(chunk)
          if (++chunks === 30) {
            controller.close()
          }
        }
      })
    )
  assert.equal(await a.inbox.bytes(file), null)
  assert.ok(chunks >= 26 && chunks < 30)
})
