import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { mkdtemp, rm, symlink, readFile, readdir, mkdir } from 'node:fs/promises'
import {
  describe,
  Downloads,
  filename,
  containedFile,
  MAX_BYTES,
  type Attachment
} from '../src/media.ts'
import { parseMessage } from '../src/messages.ts'
const url = 'https://cdn.discordapp.com/attachments/1/2/asset.png'
const image = { id: 'file1', name: 'asset.png', contentType: 'image/png', size: 9, url }
const data = Buffer.from('89504e470d0a1a0a00', 'hex')
const file = (patch: Partial<Attachment> = {}) =>
  describe({ ...image, ...patch }, 'child', 'parent')
const dir = async (t: TestContext) => {
  const d = await mkdtemp(join(tmpdir(), 'connector-'))
  t.after(() => rm(d, { recursive: true, force: true }))
  return d
}
test('image and file placeholders stay with the original prose and MIME', async () => {
  const m = await parseMessage({
    id: 'a',
    content: 'see',
    attachments: [image, { ...image, id: 'doc', name: 'memo.pdf', contentType: null }]
  })
  assert.equal(m.text, 'see\n[image]\n[file: memo.pdf]')
  assert.deepEqual(
    m.media.map((x) => x.mimeType),
    ['image/png', 'application/pdf']
  )
})
test('missing MIME defaults to extension or a non-image binary', async () => {
  assert.equal(file({ contentType: null, name: 'a.JPEG' }).mimeType, 'image/jpeg')
  assert.equal(file({ contentType: null, name: 'image' }).mimeType, 'application/octet-stream')
})
test('refuses HTML masquerading as an image from metadata, response headers or bytes', async (t) => {
  assert.equal(file({ contentType: 'text/html' }).reason, 'unsupported type')
  const root = await dir(t)
  for (const response of [
    new Response('fake', { headers: { 'content-type': 'text/html' } }),
    new Response('<!doctype html>', { headers: { 'content-type': 'image/png' } })
  ]) {
    assert.equal(await new Downloads(root, async () => response).load(file()), null)
  }
  assert.deepEqual(await readdir(root), [])
})
test('only HTTPS on the exact CDN origin, never redirects or credentials', async (t) => {
  for (const value of [
    'https://cdn.discordapp.com.evil.tld/image',
    'https://127.0.0.1/a',
    'file:///image',
    'http://cdn.discordapp.com/file',
    'https://a@cdn.discordapp.com/a'
  ]) {
    assert.equal(file({ url: value }).reason, 'untrusted URL')
  }
  const cache = new Downloads(await dir(t), async (_, options) => {
    assert.equal(options?.redirect, 'error')
    return new Response(null, { status: 302 })
  })
  assert.equal(await cache.load(file()), null)
})
test('sanitizes both separators and NUL, rejects realpath escape including linked directories', async (t) => {
  assert.equal(filename('../path\\di\u0000r\\hi.png'), 'hi.png')
  const root = await dir(t)
  const cache = join(root, 'cache')
  await mkdir(cache)
  await assert.rejects(containedFile(cache, '../out'))
  await symlink(root, join(cache, 'escape'), 'junction')
  await assert.rejects(containedFile(cache, 'escape'))
})
test('same URL coalesces across messages; different URLs share the SHA-256 content file', async (t) => {
  const root = await dir(t)
  let requests = 0
  const cache = new Downloads(root, async () => {
    requests++
    return new Response(data)
  })
  const a = file()
  const [p, q] = await Promise.all([cache.load(a), cache.load({ ...a, messageId: 'other' })])
  assert.ok(p)
  assert.equal(q, p)
  assert.equal(requests, 1)
  assert.equal(await cache.load(file({ url: `${url}?renewed` })), p)
  assert.match(basename(p), /^[0-9a-f]{64}$/)
  assert.deepEqual(await readFile(p), data)
  assert.equal((await readdir(root)).length, 1)
})
test('oversize metadata gives a readable line, chunked responses stop at the same cap', async (t) => {
  const result = await parseMessage({ id: 'a', attachments: [{ ...image, size: MAX_BYTES + 1 }] })
  assert.equal(result.text, '[image] (over 8 MiB)')
  assert.equal(result.media.length, 0)
  const cache = new Downloads(await dir(t), async () => new Response(Buffer.alloc(MAX_BYTES + 1)))
  assert.equal(await cache.load(file()), null)
})
test('403/410 leave only a placeholder with no file even after retry', async (t) => {
  const root = await dir(t)
  const cache = new Downloads(root, async () => new Response(null, { status: 403 }))
  assert.equal(await cache.load(file()), null)
  cache.request = async () => new Response(null, { status: 410 })
  assert.equal(await cache.load(file()), null)
  assert.deepEqual(await readdir(root), [])
})
test('a failed or timed-out download does not prevent the next image', async (t) => {
  const cache = new Downloads(await dir(t), async (_, options) => {
    assert.ok(options?.signal)
    throw new DOMException('timeout', 'TimeoutError')
  })
  assert.equal(await cache.load(file()), null)
  cache.request = async () => new Response(data)
  assert.ok(await cache.load(file({ url: `${url}?other` })))
})
test('snapshot media retains child id and root context; stickers do not download', async () => {
  const m = await parseMessage({
    id: 'root',
    messageSnapshots: [{ id: 'child', attachments: [image], stickers: [{ name: 'hello' }] }]
  })
  assert.deepEqual(
    m.media.map((x) => [x.messageId, x.parentId]),
    [['child', 'root']]
  )
  assert.match(m.text, /\[sticker: hello\]/)
})
test('mismatched image extension and contentType both pass and download re-encoded bytes', async (t) => {
  const png = Buffer.from('89504e470d0a1a0a00', 'hex')
  const webp = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WEBP'),
    Buffer.from([0])
  ])
  const asJpg = file({
    name: 'a.jpg',
    contentType: 'image/png',
    url: 'https://cdn.discordapp.com/attachments/1/2/a.jpg'
  })
  const asPng = file({
    name: 'b.png',
    contentType: 'image/webp',
    url: 'https://cdn.discordapp.com/attachments/1/2/b.png'
  })
  assert.equal(asJpg.reason, undefined)
  assert.equal(asPng.reason, undefined)
  const root = await dir(t)
  const cache = new Downloads(root, async (url) =>
    !!url && String(url).endsWith('a.jpg')
      ? new Response(png, { headers: { 'content-type': 'image/jpeg' } })
      : new Response(webp, { headers: { 'content-type': 'image/png' } })
  )
  const p = await cache.load(asJpg)
  assert.ok(p)
  assert.deepEqual(await readFile(p), png)
  const w = await cache.load(asPng)
  assert.ok(w)
  assert.deepEqual(await readFile(w), webp)
})
test('avif, bmp, heic and image/jpg aliases pass the whitelist and their magic bytes', async (t) => {
  const root = await dir(t)
  const cases: [string, string, string | null, Buffer][] = [
    [
      'a.avif',
      'image/avif',
      'image/avif',
      Buffer.from('0000001866747970617669660000000061766966', 'hex')
    ],
    ['a.bmp', 'image/bmp', null, Buffer.from('424d00000000', 'hex')],
    [
      'a.heic',
      'image/heic',
      'application/octet-stream',
      Buffer.from('0000001866747970686569630000000068656963', 'hex')
    ],
    ['a.jpg', 'image/jpeg', 'image/jpg', Buffer.from('ffd8ffe000104a464946', 'hex')]
  ]
  for (const [name, expected, contentType, bytes] of cases) {
    const m = file({
      name,
      contentType,
      url: `https://cdn.discordapp.com/attachments/1/2/${name}`
    })
    assert.equal(m.reason, undefined, name)
    assert.equal(m.mimeType, expected, name)
    assert.ok(
      await new Downloads(root, async () => new Response(new Uint8Array(bytes))).load(m),
      name
    )
  }
})
test('html masquerading as an image and image/svg+xml stay refused', async (t) => {
  const root = await dir(t)
  assert.equal(file({ contentType: 'text/html' }).reason, 'unsupported type')
  assert.equal(
    file({
      name: 'a.svg',
      contentType: 'image/svg+xml',
      url: 'https://cdn.discordapp.com/attachments/1/2/a.svg'
    }).reason,
    'unsupported type'
  )
  const svg = file({ name: 'b.svg', contentType: 'image/svg+xml' })
  assert.equal(
    await new Downloads(root, async () => new Response(Buffer.from('<svg/>'))).load(svg),
    null
  )
})
