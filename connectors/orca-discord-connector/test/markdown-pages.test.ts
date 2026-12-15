import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chunks, outgoing } from '../src/markdown.ts'

test('pipe tables, rules and nested lists change only outside code', () => {
  const table = '| Key | Example |\n|:---|---:|\n| a\\|b | `a|b` |\n| c | d |'
  const prose = [
    'Intro',
    '---',
    table,
    '',
    '***',
    '',
    '',
    '- first',
    '          - second',
    '                    - third',
    '___',
    '> done'
  ].join('\n')
  const code = ['````md', '```', prose, '@here [label](file:///demo/report.md)', '````'].join('\n')
  const [msg] = outgoing(`${prose}\n${code}`)
  assert.equal(
    msg.content,
    `Intro\n\n- Key：a\\|b · Example：\`a|b\`\n- Key：c · Example：d\n\n- first\n  - second\n    - third\n\n> done\n${
      code
    }`
  )
  assert.equal(outgoing('```example```\n---\nend')[0].content, '```example```\n\nend')
  assert.equal(outgoing('x | y\n--- | ---\n1 | 2')[0].content, '- x：1 · y：2')
})

test('links keep human labels, native references, nested parentheses and inline code', () => {
  const code = '`[raw](file:///demo/a.md)`'
  const input = `[报告](file:///Q:/demo/weekly%20check(1).md) <file:///demo/a%20b.pdf> [link](https://example.org/a(b)) [already](<https://example.org>) **https://example.org** #ops ${
    code
  }`
  const expected = `\`报告\` \`a b.pdf\` [link](<https://example.org/a(b)>) [already](<https://example.org>) **<https://example.org>** <#123456789012345678> ${
    code
  }`
  const [part] = outgoing(
    input,
    [],
    [{ name: 'ops', id: '123456789012345678', isThread: () => false }]
  )
  assert.equal(part.content, expected)
  assert.equal(outgoing(expected)[0].content, expected)
})

test('page boundaries prefer paragraphs, headings, lines and punctuation in order', () => {
  for (const [a, b] of [
    ['\n\n', 'x\n'],
    ['\n', '### Title\n'],
    ['\n', 'x。'],
    ['。', 'x ']
  ]) {
    const prefix = 'x'.repeat(1500) + a
    const body = prefix + b + '尾'.repeat(600)
    assert.deepEqual(chunks(body), [prefix, body.slice(prefix.length)])
  }
})

test('links, emphasized spans, short fences and inline code move whole across the character limit', () => {
  for (const token of [
    `[a **b**](<https://example.org/${'x'.repeat(120)}>)`,
    `**${'word '.repeat(30)}\`**\`**`,
    `\`${'abc '.repeat(30)}\``,
    `\`\`\`ts\n${'a'.repeat(100)}\n\`\`\``
  ]) {
    const body = `${'a'.repeat(1920) + (token.startsWith('```') ? '\n' : '') + token}\n${'b'.repeat(300)}`
    const pages = chunks(body)
    assert.equal(pages.join(''), body)
    assert.ok(pages.some((page) => page.includes(token)))
    assert.ok(pages.every((page) => page.length <= 2000))
  }
})

test('oversize fences reopen with the original language and preserve every complete line', () => {
  const code = '---\n| a | b |\n| --- | --- |\n| https://example.org | @here |\n'.repeat(180)
  const parts = outgoing(`\`\`\`ts\n${code}\`\`\``, [], undefined, Infinity)
  assert.ok(parts.length > 4)
  for (const { content } of parts) {
    assert.ok(content.length < 2000)
    assert.match(content, /^```ts\n[\s\S]+\n```$/)
  }
  assert.equal(parts.map((p) => p.content.slice(6, -3)).join(''), code)
})
