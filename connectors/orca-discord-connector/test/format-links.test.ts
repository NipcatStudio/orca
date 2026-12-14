import { formatLinks } from '../src/format-links.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { outgoing } from '../src/markdown.ts'

const channels = [
  '功能',
  '功能需求',
  '建设中',
  'ops',
  'ops-team',
  'dup',
  'dup',
  '115',
  'thread'
].map((name, i) => ({
  name,
  id: String(123456789012345670n + BigInt(i)),
  isThread: () => name === 'thread'
}))
test('native inline references render with mentions disabled', () => {
  const tokens = [
    '<#123456789012345678>',
    '<@123456789012345678>',
    '<@!123456789012345678>',
    '<@&123456789012345678>',
    '<t:1700000000>',
    '<t:1700000000:R>'
  ]
  const [message] = outgoing(`${tokens.map((v) => `\`${v}\``).join(' ')} @everyone @here`)
  assert.equal(message.content, `${tokens.join(' ')} @\u200beveryone @\u200bhere`)
  assert.deepEqual(message.allowedMentions, { parse: [], repliedUser: false })
})
test('only unique whole non-thread names become links, before chunking', () => {
  const [msg] = outgoing('请看#功能需求，`#建设中` #ops-team #ops.', [], channels)
  assert.equal(
    msg.content,
    '请看<#123456789012345671>，<#123456789012345672> <#123456789012345674> <#123456789012345673>.'
  )
  assert.equal(outgoing('#ops '.repeat(110), [], channels).length, 2)
})
test('code, URLs, headings, partial matches, duplicates and item numbers remain literal', () => {
  const body = [
    '### 标题',
    '# 标题',
    'https://example.org/a/#ops https://example.org#功能需求 [x](#ops)',
    '#115 #dup `#dup` #thread <#123456789012345678> #ops-more #ops2 #功能需求表 x#ops',
    '`echo #ops` ``#ops`` `<@123>` `<t:10:x>`',
    '```md',
    '#功能需求 `#建设中` `<t:10:F>`',
    '```',
    '```',
    '#ops'
  ].join('\n')
  assert.equal(formatLinks(body, channels), body)
})
