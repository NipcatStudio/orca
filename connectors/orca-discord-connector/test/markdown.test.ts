import { test } from 'node:test'
import assert from 'node:assert/strict'
import { outgoing, normalizeEmbedText, safeText, trustedLink, chunks } from '../src/markdown.ts'
import { parseMessage } from '../src/messages.ts'
test('code, escaped punctuation and spoiler survive, forged delimiters do not', () => {
  const input = '```md\n**bold** [x](y) # - @here\n```\n`a*b*c` \\* \\_ ||spoiler||'
  assert.equal(safeText(`\u0001${input}\u0002`), input)
})
test('plain, labeled and automatic links appear once, jump links must be on trusted hosts', () => {
  const line = 'https://x [label](https://y) <https://z>'
  assert.equal(safeText(line), line)
  assert.ok(trustedLink('https://discord.com/channels/1/2/3'))
  assert.ok(trustedLink('https://cdn.discordapp.com/abc'))
  for (const url of [
    'https://discord.com/not-a-jump',
    'https://evil.tld/a',
    'https://applink.example.com'
  ]) {
    assert.equal(trustedLink(url), false)
  }
})
test('everyone, here, role, user and timestamp syntax cannot trigger a ping', () => {
  const [m] = outgoing('@everyone @here <@&123> <@123> <t:1700000000:R>')
  assert.deepEqual(m.allowedMentions, { parse: [], repliedUser: false })
  assert.equal(
    m.content,
    '@\u200beveryone @\u200bhere <\u200b@&123> <\u200b@123> <\u200bt:1700000000:R>'
  )
})
test('safeText strips C0 controls except newline and tab', () => {
  assert.equal(safeText('a\u0007b\u000bc\u007fd\u0000e'), 'abcde')
  assert.equal(safeText('line1\nline2\tend'), 'line1\nline2\tend')
})
test('normalizeEmbedText softens headings, collapses blank lines and clips by code point', () => {
  assert.equal(normalizeEmbedText('# 标题\n\n\n## 小节\n正文', 100), '**标题**\n\n**小节**\n正文')
  assert.equal(normalizeEmbedText('```\n# code\n```', 100), '```\n# code\n```')
  const clipped = normalizeEmbedText('😺'.repeat(20), 10)
  assert.equal(Array.from(clipped).length, 10)
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(clipped))
})
test('long fenced lines reopen the language and preserve surrogate pairs', () => {
  const input = '😺'.repeat(2500)
  const parts = chunks(`\`\`\`js\n${input}\n\`\`\``)
  assert.equal(parts.length, 3)
  for (const part of parts) {
    assert.ok(part.length <= 2000)
    assert.match(part, /^```js\n(?:😺)+\n```$/u)
  }
  assert.equal(parts.map((x) => x.slice(6, -4)).join(''), input)
  assert.equal(chunks('a'.repeat(2001)).length, 2)
})
test('past four parts the entire reply is uploaded as a single Markdown attachment', () => {
  const value = 'z'.repeat(8001)
  const parts = outgoing(value)
  assert.equal(parts.length, 1)
  assert.equal(parts[0].files?.[0].attachment.toString(), value)
})
test('empty, sticker-only and attachment-only input always gets a nonempty deterministic line', async () => {
  assert.equal((await parseMessage({ id: 'a' })).text, '[empty message]')
  assert.equal((await parseMessage({ id: 'b', stickers: [{ name: 'w' }] })).text, '[sticker: w]')
  assert.equal(
    (
      await parseMessage({
        id: 'c',
        attachments: [{ id: 'x', name: 'doc', url: 'https://cdn.discordapp.com/x', size: 1 }]
      })
    ).text,
    '[file: doc]'
  )
})
