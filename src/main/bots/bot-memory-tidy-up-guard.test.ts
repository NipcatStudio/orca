import { expect, it } from 'vitest'
import type { BotMemoryHistoryRow } from '#shared/bots/soul-memory/bot-memory-history'
import { tidyUpForgotten } from './bot-memory-tidy-up-forgotten'
import { tidyUpFormat } from './soul-memory/bot-memory-tidy-up-format'
import { checkTidyUpDraft } from './soul-memory/bot-memory-tidy-up-draft'

const fact = (body: string) => `- 2026-01-01 ${body}`
const entry = (body: string) => ({ line: fact(body), after: null })
function removed(body: string, added: string[] = []): BotMemoryHistoryRow {
  return {
    id: 'one',
    at: 100,
    by: { kind: 'owner' },
    undoable: true,
    change: { removed: [entry(body)], added: added.map(entry) }
  }
}
const original = 'Prefer concise weekly reports'

it('honors undo of additions, undo of deletions, edits and later recoveries', () => {
  const deletion = removed(original)
  const undo: BotMemoryHistoryRow = {
    id: 'undo',
    by: { kind: 'undo', of: 'one' },
    at: 110,
    undoable: true,
    change: { removed: [], added: [entry(original)] }
  }
  expect(tidyUpForgotten([undo, deletion], 120).hidden(fact(original))).toBe(false)
  const addition = { ...deletion, change: undo.change }
  expect(
    tidyUpForgotten([{ ...undo, change: deletion.change }, addition], 120).blocked(fact(original))
  ).toBe(true)
  const edit = removed(original, ['Prefer concise weekly reports.'])
  expect(tidyUpForgotten([edit], 120).hidden(fact(`${original}.`))).toBe(false)
  expect(
    tidyUpForgotten([deletion, { ...addition, id: 'two', at: 101 }], 120).hidden(fact(original))
  ).toBe(false)
  expect(
    tidyUpForgotten([deletion, { ...addition, id: 'two', at: 99 }], 120).blocked(fact(original))
  ).toBe(true)
})

it.each([
  ['上下文压缩非主问题，防生成质量漂移', '上下文压缩不是主问题，防生成质量漂移'],
  ['长任务规则与软链统一为全局单源', '长任务分工规则采用全局单源软链共用'],
  ['总计 12,000 字符', '总计 12000 字符'],
  ['上限 60 行、归档 20 行', '归档 20 行、上限 60 行'],
  ['2026-12-17 起每日跑 2 次', '每日跑 2 次'],
  ['不要自动改变报告格式', '莫自动改变报告格式'],
  ['无需修改当前模板', '未修改当前模板']
])('blocks a rewrite of %s', (before, after) => {
  const guard = tidyUpForgotten([removed(before)], 110)
  expect(guard.hidden(after)).toBe(true)
  expect(guard.blocked(fact(after))).toBe(true)
})

it('distinguishes changed limits, opposite polarity and unrelated decisions', () => {
  const guard = tidyUpForgotten(
    [removed('总计 12,000 字符'), removed('非默认启用快速模式'), removed(original)],
    110
  )
  for (const body of ['总计 15000 字符', '默认启用快速模式', 'Prefer detailed monthly reports']) {
    expect(guard.blocked(fact(body))).toBe(false)
  }
})

it.each(['不错', '不断', '不论', '不要紧'])('does not flip polarity on %s', (phrase) => {
  const guard = tidyUpForgotten([removed('保留琥珀色的文件夹')], 110)
  expect(guard.blocked(fact(`保留琥珀色 文件夹 ${phrase}`))).toBe(true)
})

it('screens credentials before a budget cut can remove their context', () => {
  const text = `Password is ${'x'.repeat(4100)}fictional-value`
  const { prompt } = tidyUpFormat({
    memory: '',
    files: [],
    chats: [{ title: null, lines: [{ by: 'owner', text, at: 101 }] }],
    today: '2026-01-02',
    pilot: false
  })
  expect(prompt).not.toContain('fictional-value')
})

it.each(['From now on, ', '我重申一下：', '以后还是保持：'])(
  'restores only the dated assertion after %s',
  (prefix) => {
    const guard = tidyUpForgotten([removed(original), removed('Keep the amber folder')], 110)
    const text = `> Keep the amber folder\n${prefix}${original}`
    const chats = guard.screenChats(
      [{ title: null, lines: [{ by: 'owner', text, at: 101 }] }],
      false
    )
    expect(chats[0].lines[0].text).toBe('…\n[restated fact 1]')
    expect(guard.restore(`${fact('[restated fact 1]')} \t\n- Other`)).toBe(
      `${fact(original)}\n- Other`
    )
    expect(guard.blocked(fact(original))).toBe(false)
    expect(guard.blocked(fact('Keep the amber folder'))).toBe(true)
  }
)

it('keeps the replacement clause without treating the retired rule as reaffirmed', () => {
  const guard = tidyUpForgotten([removed(original)], 110)
  const text = 'We no longer prefer concise weekly reports; switch to monthly dashboards'
  const chats = guard.screenChats([{ title: null, lines: [{ by: 'owner', text, at: 101 }] }], false)
  expect(chats[0].lines[0].text).toContain('switch to monthly dashboards')
  expect(chats[0].lines[0].text).not.toContain('concise weekly')
  expect(guard.blocked(fact(original))).toBe(true)
})

it.each([
  'Sample API password is fictional-123',
  'Sample API password now fictional-123',
  '口令为 fictional-123',
  'The passphrase was fictional-123'
])('keeps natural credentials out of both prompts and the checked draft: %s', (text) => {
  const guard = tidyUpForgotten([removed('Sample API password=[redacted]')], 110)
  for (const pilot of [false, true]) {
    const { prompt } = tidyUpFormat({
      memory: fact(text),
      files: [{ name: 'notes', text }],
      chats: [{ title: text, lines: [{ by: 'owner', text, question: text, at: 101 }] }],
      today: '2026-01-02',
      pilot,
      forgotten: guard
    })
    expect(prompt).not.toContain('fictional-123')
  }
  const checked = checkTidyUpDraft(
    '',
    { index: `${fact(text)}\n${fact(original)}\n`, topics: new Map(), replaced: [] },
    guard
  )
  expect(checked).toMatchObject({ plan: { change: { added: [{ line: fact(original) }] } } })
})
