import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { MessageFlags, MessagePayload } from 'discord.js'
import { commentText } from '../src/comment-files.ts'
import { syncTopic } from '../src/topics.ts'
import type { FilePart } from '../src/markdown.ts'
import { testHost } from './host.ts'
import { setup } from './inbox-fixture.ts'
import { item } from './topics-fixture.ts'

const root = '/store/agent-session-attachments/12345678-1234-4321-8123-123456789abc/'
const win = `Q:${root.replaceAll('/', '\\')}`
type Payload = { content: string; files?: FilePart[]; flags: number }
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

async function mirror(t: TestContext, data: Record<string, unknown>, rejectFiles = false) {
  const { a } = await setup(t)
  const sent: Payload[] = []
  const host = testHost(t, {
    async call(method, params) {
      if (method === 'channel.botItems.events') {
        return { events: [{ id: 1, kind: 'commented', actor: { kind: 'bot' }, data }] }
      }
      if (method === 'channel.seam.readMute') {
        return { muted: false }
      }
      if (method !== 'channel.attachments.read') {
        throw new Error('Unexpected host call')
      }
      const path = String(params.path)
      const name = path.split(/[\\/]/).at(-1)
      if (!name || name === 'missing.md' || !(path.startsWith(root) || path.startsWith(win))) {
        throw new Error(path)
      }
      const bytes =
        name === 'big.gif'
          ? Buffer.alloc(8 * 1024 * 1024 + 1)
          : name === 'proof.png'
            ? png
            : Buffer.from(name)
      return { name, bytes: bytes.toString('base64') }
    }
  })
  a.api.create = async () => 'thread'
  t.mock.method(a.api, 'channel', async () => ({
    async send(payload: Payload) {
      if (rejectFiles && payload.files?.length) {
        throw new Error('Cannot attach files')
      }
      sent.push(payload)
      return { id: String(sent.length) }
    }
  }))
  const current = { ...item, ownerBotId: 'bot', lastEventId: 1 }
  await syncTopic(a.api.state, a.api, host, 'account', [], current)
  await syncTopic(a.api.state, a.api, host, 'account', [], current)
  assert.equal(a.api.state.topic(item.uid)?.cursor, 1)
  return sent
}

test('native comment images and quoted file references become Discord uploads without local paths', async (t) => {
  const images = ['a.png', 'b.jpg', 'c.jpeg', 'd.webp', 'e.gif', 'f.png'].map((name) => ({
    path: root + name,
    name,
    bytes: 5
  }))
  const sent = await mirror(t, {
    text: `Done\n@${win}first.md\n@"${win}second report.md"\n[copy](${root}a.png)`,
    images
  })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].content, 'Done\nfirst.md\nsecond report.md\na.png')
  assert.equal(sent[0].flags & MessageFlags.SuppressEmbeds, 0)
  const uploads = await Promise.all(
    (sent[0].files ?? []).map((file) => MessagePayload.resolveFile(file))
  )
  assert.deepEqual(
    uploads.map((f) => f.name),
    ['a.png', 'b.jpg', 'c.jpeg', 'd.webp', 'e.gif', 'f.png', 'first.md', 'second report.md']
  )
  assert.deepEqual(uploads[0].data, Buffer.from('a.png'))
  assert.deepEqual(uploads[7].data, Buffer.from('second report.md'))
})

test('attachment-only events split into batches and skip Discord echoes', async (t) => {
  const images = Array.from({ length: 11 }, (_, i) => `${root}${i}.png`)
  const sent = await mirror(t, { images, attachments: [{ path: images[0] }] })
  assert.deepEqual(
    sent.map((p) => p.files?.length),
    [10, 1]
  )
  assert.deepEqual(
    sent[1].files?.map((f) => f.name),
    ['10.png']
  )
  assert.deepEqual(await mirror(t, { images, requestId: 'discord:msg:42' }), [])
})

test('unreadable and oversized attachments do not discard the text or other files', async (t) => {
  const sent = await mirror(t, {
    text: 'Deliver',
    files: [`${root}missing.md`, { path: `${root}big.gif` }],
    attachments: [`${root}ok.pdf`]
  })
  assert.equal(sent[0].content, 'Deliver')
  assert.deepEqual(
    sent[0].files?.map((f) => f.name),
    ['ok.pdf']
  )
  assert.equal(sent[1].content, 'Attachments: missing.md (unavailable), big.gif (over 8 MiB)')
})

test('Discord upload rejection still delivers the comment and safe names, even for long replies', async (t) => {
  const sent = await mirror(t, { text: 'Deliver', images: [`${root}shot.png`] }, true)
  assert.deepEqual(
    sent.map((p) => p.content),
    ['Deliver', 'Attachments: shot.png (upload failed)']
  )
  const body = 'x'.repeat(9000)
  const long = await mirror(t, { text: body }, true)
  assert.equal(long.map((p) => p.content).join(''), body)
})

test('store links respect quoting, file URLs and ordinary links without reading arbitrary paths', () => {
  const paths = new Set<string>()
  const body = commentText(
    `@'${root}a b.md' [report](file://${root}c%20d.pdf) @/private/other.txt [docs](https://example.org/docs)`,
    paths
  )
  assert.equal(body, 'a b.md `report` other.txt [docs](https://example.org/docs)')
  assert.equal(
    commentText(`See @${win}readme.md, file://${root}more.pdf.`),
    'See readme.md, `more.pdf`.'
  )
  assert.deepEqual([...paths], [`${root}a b.md`, `${root}c d.pdf`])
})

test('a PNG keeps its preview flag and bytes alongside 16 individually quiet links', async (t) => {
  const urls = Array.from({ length: 16 }, (_, i) => `https://example.org/${i}/${'a'.repeat(120)}`)
  const text = urls.map((url) => `[doc](${url})`).join(' · ')
  const sent = await mirror(t, { text, images: [`${root}proof.png`] })
  assert.equal(sent.length, 2)
  assert.equal(sent[0].flags, MessageFlags.SuppressNotifications)
  assert.ok(sent[1].flags & MessageFlags.SuppressEmbeds)
  const [file] = sent[0].files ?? []
  const upload = await MessagePayload.resolveFile(file)
  assert.equal(upload.name, 'proof.png')
  assert.deepEqual(upload.data, png)
  assert.equal(
    sent.map((m) => m.content).join(''),
    urls.map((url) => `[doc](<${url}>)`).join(' · ')
  )
  for (const msg of sent) {
    assert.match(msg.content, /^(?:\[doc\]\(<https:\/\/[^>]+>\)|[ ·])+$/)
  }
})

test('code samples neither disclose additional files through uploads nor lose their literals', () => {
  const paths = new Set<string>()
  const code = [
    `\`@${win}demo.md\``,
    '```md',
    `[demo](file://${root}proof.png)`,
    `@${win}demo.md`,
    '```'
  ].join('\n')
  assert.equal(commentText(code, paths), code)
  assert.equal(paths.size, 0)
})

test('oversized links survive even if the Markdown fallback cannot upload', async (t) => {
  const url = `https://example.org/${'a'.repeat(2100)}`
  const sent = await mirror(t, { text: `[doc](${url})` }, true)
  assert.equal(sent.map((m) => m.content.slice(6, -4)).join(''), `[doc](<${url}>)`)
  for (const msg of sent) {
    assert.ok(msg.content.length <= 2000)
  }
})
