import { test } from 'node:test'
import assert from 'node:assert/strict'
import { forwards, parseMessage, embedText, type Entry } from '../src/messages.ts'
const entries = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    content: `line ${i}.`,
    createdTimestamp: Date.UTC(2026, 0, 1, 3, i),
    author: { displayName: `A${i}` }
  }))
test('quotes only the first line, retains target and never repeats a circular reference', async () => {
  const a = { id: 'a', content: 'body', reference: { messageId: 'b' } }
  const b = {
    id: 'b',
    author: { username: 'B' },
    content: 'one\ntwo',
    reference: { messageId: 'a' }
  }
  const m = await parseMessage(a, async () => b)
  assert.equal(m.text, '> B: one…\nbody')
  assert.equal(m.replyTo, 'b')
})
test('deleted or hidden references do not discard the message', async () => {
  const m = await parseMessage(
    { id: 'a', content: 'keep', reference: { messageId: 'gone' } },
    async () => {
      throw new Error('Unavailable')
    }
  )
  assert.equal(m.text, '> 引用消息不可用\nkeep')
})
test('native snapshot collection shows count, author and local clock, zone only once', async () => {
  const snapshots = new Map(entries(3).map((e) => [e.id, e]))
  const m = await parseMessage({ id: 'a', messageSnapshots: snapshots }, undefined, { zone: 'UTC' })
  assert.equal(m.text, 'Forward (3) · UTC\nA0 03:00: line 0.\nA1 03:01: line 1.\nA2 03:02: line 2.')
})
test('iterative nesting past three levels, cycle and count cap with continuation', async () => {
  const nested: Entry[] = entries(101)
  nested.forEach((e, i) => {
    e.messageSnapshots = [nested[(i + 1) % nested.length]]
  })
  const result = await forwards('x', async () => [nested[0]])
  assert.equal(result?.next, 100)
  assert.match(result!.text, /line 99\.\n剩余 1 条 · continue offset=100$/)
})
test('40 messages all fit; offset paging has no gaps or duplicates', async () => {
  const load = async () => entries(40)
  const all = await forwards('p', load)
  const lines = (s: string) => s.match(/line \d+\./g) ?? []
  assert.equal(lines(all!.text).length, 40)
  const parts = []
  let offset: number | null = 0
  while (offset !== null) {
    const page = await forwards('p', load, { offset, limit: 13 })
    parts.push(...lines(page!.text))
    offset = page!.next
  }
  assert.deepEqual(parts, lines(all!.text))
})
test('a single oversized snapshot is visibly truncated to budget', async () => {
  const page = await forwards('p', async () => [{ id: 'big', content: 'a'.repeat(40000) }])
  assert.ok(page!.text.length <= 30000)
  assert.match(page!.text, /truncated/)
})
test('five media maximum with locators retained on overflow', async () => {
  const attachments = entries(7).map((e) => ({
    id: e.id,
    name: 'note.txt',
    url: 'https://cdn.discordapp.com/x',
    size: 2
  }))
  const page = await forwards('p', async () => [{ id: 'child', attachments }])
  assert.equal(page!.media.length, 5)
  assert.match(page!.text, /\[file: note.txt\] discord:msg:p\/child\/m6/)
})
test('failed snapshot reads or no children degrade without losing original text', async () => {
  assert.equal(
    await forwards('p', async () => {
      throw new Error('Unavailable')
    }),
    null
  )
  assert.equal(await forwards('p', async () => []), null)
  const result = await parseMessage({ id: 'a', reference: { type: 1 }, content: 'original' })
  assert.equal(result.text, 'original\n[转发内容不可读]')
})
test('embed quote is flattened once; malformed fields are skipped and order is preserved', async () => {
  const m = await parseMessage(
    { id: 'a', content: 'keep', reference: { messageId: 'b' } },
    async () => ({ id: 'b', embeds: [{ title: 'a\\*b' }] })
  )
  assert.equal(m.text, '> Unknown: a\\*b\nkeep')
  assert.equal(embedText({ fields: [null, false, 'bad', {}] }), '')
  const fields = entries(26).map((e) => ({ name: e.id, value: 'z'.repeat(235) }))
  const card = embedText({ fields })
  assert.ok(card.length > 6000)
  assert.deepEqual(
    card.split('\n').map((line) => line.split(':')[0]),
    fields.map((f) => f.name)
  )
})
test('reply to an image message quotes its image and marks the quote line', async () => {
  const m = await parseMessage(
    { id: 'a', content: '<@bot> what is this?', reference: { messageId: 'b' } },
    async () => ({
      id: 'b',
      author: { displayName: 'B' },
      content: 'look at this',
      attachments: [
        {
          id: 'q1',
          name: 'shot.jpg',
          contentType: 'image/png',
          size: 20,
          url: 'https://cdn.discordapp.com/attachments/1/2/shot.jpg'
        }
      ]
    })
  )
  assert.deepEqual(
    m.media.map((x) => [x.id, x.messageId, x.mimeType]),
    [['q1', 'b', 'image/png']]
  )
  assert.match(m.text, /^> B: look at this… \[image\]\n<@bot> what is this\?$/)
  assert.equal(m.replyTo, 'b')
})
test('current attachments win over quoted ones and the quote adds at most four', async () => {
  const attachment = (id: string) => ({
    id,
    name: `${id}.png`,
    contentType: 'image/png',
    size: 9,
    url: `https://cdn.discordapp.com/attachments/1/2/${id}.png`
  })
  const quoted = Array.from({ length: 6 }, (_, i) => attachment(`q${i}`))
  const own = Array.from({ length: 8 }, (_, i) => attachment(`o${i}`))
  const reply = async () => ({ id: 'b', content: 'old', attachments: quoted })
  const full = await parseMessage(
    { id: 'a', content: 'mine', attachments: own, reference: { messageId: 'b' } },
    reply
  )
  assert.deepEqual(
    full.media.map((x) => x.id),
    [...own.map((x) => x.id), 'q0', 'q1']
  )
  const few = await parseMessage(
    { id: 'a', content: 'mine', attachments: own.slice(0, 2), reference: { messageId: 'b' } },
    reply
  )
  assert.deepEqual(
    few.media.map((x) => x.id),
    ['o0', 'o1', 'q0', 'q1', 'q2', 'q3']
  )
})
test('a deeper reference chain never pulls its images into the reply', async () => {
  const deep = await parseMessage(
    { id: 'a', content: 'hi', reference: { messageId: 'b' } },
    async (id) =>
      id === 'b'
        ? { id: 'b', content: 'mid', reference: { messageId: 'c' } }
        : {
            id: 'c',
            content: 'deep',
            attachments: [
              {
                id: 'd0',
                name: 'deep.png',
                contentType: 'image/png',
                size: 9,
                url: 'https://cdn.discordapp.com/attachments/1/2/deep.png'
              }
            ]
          }
  )
  assert.equal(deep.media.length, 0)
})
