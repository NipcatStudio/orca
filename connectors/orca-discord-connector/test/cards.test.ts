import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ButtonStyle, ComponentType } from 'discord.js'
import { cardId } from '../src/buttons.ts'
import { State } from '../src/state.ts'
import {
  item,
  interaction,
  type Row,
  type Embed,
  harness,
  threeQuestions,
  type MenuOption,
  actionsOf,
  HEAD,
  DONE
} from './cards-fixture.ts'

test('multi-question classic card splits into per-question embeds with Q/A labels and Q-prefixed selects', async (t) => {
  const { sent, ask } = await harness(t, {
    text: '请帮我拍板',
    context: '设计背景\n\n1. 用哪个方案？\n   - 方案 A\n   - 方案 B',
    questions: threeQuestions
  })
  const { id } = await ask()
  assert.equal(sent.length, 1)
  const body = sent[0] as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(body.content, '<@300000000000000000> 需要你拍板（共 3 题）：请帮我拍板\n设计背景')
  assert.deepEqual(body.embeds, [
    {
      color: 0xf97316,
      title: 'Q1 · 用哪个方案？',
      description: '**A.** 方案 A — 快速上线 · `★推荐`\n**B.** 方案 B — 更稳妥'
    },
    {
      color: 0xf97316,
      title: 'Q2 · 什么时候发布？',
      description: '**A.** 今天 — 立即发布\n**B.** 明天 — 先观察一天 · `★推荐`'
    },
    {
      color: 0xf97316,
      title: 'Q3 · 要不要通知用户？',
      description: '**A.** 通知 — 发布公告 · `★推荐`\n**B.** 不通知',
      footer: { text: '也可以直接回复本帖' }
    }
  ])
  assert.equal(body.components.length, 4)
  for (const [index, row] of body.components.slice(0, 3).entries()) {
    const menu = row.toJSON().components[0]!
    assert.equal(menu.type, ComponentType.StringSelect)
    assert.equal(menu.custom_id, `orca:sel:${id}:${index}`)
    assert.ok(String(menu.placeholder).startsWith(`Q${index + 1} · 请选择：`))
  }
  const first = body.components[0]!.toJSON().components[0] as { options: MenuOption[] }
  assert.deepEqual(
    first.options.map((o) => [o.label, o.description, o.default === true, o.emoji]),
    [
      ['Q1 · A. 方案 A', '★推荐 · 快速上线', true, undefined],
      ['Q1 · B. 方案 B', '更稳妥', false, undefined]
    ]
  )
  assert.deepEqual(
    actionsOf(body.components[3]).map((a) => [a.label, a.style, a.custom_id, a.disabled === true]),
    [['按推荐提交', ButtonStyle.Primary, `orca:rec:${id}`, false]]
  )
})

test('selecting a dropdown keeps the submit Primary, and submit collapses to quoted answers', async (t) => {
  const { account, ask, comments, group } = await harness(t, {
    text: '请帮我拍板',
    context: '设计背景',
    questions: threeQuestions
  })
  const { message, id } = await ask()
  const select = interaction({ customId: `orca:sel:${id}:1`, messageId: message, values: ['0'] })
  await account.click(select.body as never)
  assert.equal(select.deferred(), 0)
  const refreshed = select.updates[0] as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(
    refreshed.content,
    '<@300000000000000000> 需要你拍板（共 3 题）：请帮我拍板\n设计背景'
  )
  assert.equal(
    refreshed.embeds[1]?.description,
    '**A.** 今天 — 立即发布\n**B.** 明天 — 先观察一天 · `★推荐`'
  )
  const menu = refreshed.components[1]!.toJSON().components[0] as { options: MenuOption[] }
  assert.deepEqual(
    menu.options.map((o) => [o.label, o.default === true]),
    [
      ['Q2 · A. 今天', true],
      ['Q2 · B. 明天', false]
    ]
  )
  assert.deepEqual(
    actionsOf(refreshed.components[3]).map((a) => [a.label, a.style, a.custom_id]),
    [['提交选择', ButtonStyle.Primary, `orca:sub:${id}`]]
  )

  const submit = interaction({ customId: `orca:sub:${id}`, messageId: message })
  await account.click(submit.body as never)
  assert.equal(comments.length, 1)
  assert.equal(
    comments[0]!.text,
    '用哪个方案？ → 方案 A\n什么时候发布？ → 今天\n要不要通知用户？ → 通知'
  )
  assert.equal(comments[0]!.questionId, 'e1')
  assert.equal(comments[0]!.requestId, `discord:msg:${message}`)
  const edit = submit.edits[0] as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(
    edit.content,
    `✅ **已确认**：请帮我拍板\n> 用哪个方案？ → 方案 A\n> 什么时候发布？ → 今天\n> 要不要通知用户？ → 通知${DONE}`
  )
  assert.deepEqual(edit.embeds, [])
  const expand = actionsOf(edit.components[0])[0]!
  assert.deepEqual([expand.label, expand.style], ['原问题', ButtonStyle.Secondary])
  assert.equal(expand.custom_id, `orca:exp:${id}:1`)
  const archive = account.api.state.getArchiveByGroup(group)
  assert.equal(archive?.origin, 'discord')
  assert.equal(archive?.answer, comments[0]!.text)
})

test('a multi-select question starts disabled, joins several picks with 、 and asks for a pick when none is staged', async (t) => {
  const { account, sent, ask, comments } = await harness(t, {
    text: '请选择风险',
    questions: [
      {
        prompt: '选哪些风险？',
        multi: true,
        options: [{ label: '性能' }, { label: '安全' }, { label: '兼容' }]
      }
    ]
  })
  const { message, id } = await ask()
  const asked = sent[0] as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(asked.content, `${HEAD}选哪些风险？`)
  assert.deepEqual(asked.embeds, [
    {
      color: 0xf97316,
      title: '选哪些风险？（可多选）',
      description: '**A.** 性能\n**B.** 安全\n**C.** 兼容',
      footer: { text: '也可以直接回复本帖' }
    }
  ])
  const initial = actionsOf(asked.components[1])[0]!
  assert.deepEqual(
    [initial.label, initial.style, initial.disabled],
    ['提交选择', ButtonStyle.Primary, true]
  )
  const empty = interaction({ customId: `orca:sub:${id}`, messageId: message })
  await account.click(empty.body as never)
  assert.equal(comments.length, 0)
  assert.equal(empty.replies[0]?.content, '请先完成第 1 题的选择')

  const select = interaction({
    customId: `orca:sel:${id}:0`,
    messageId: message,
    values: ['2', '0']
  })
  await account.click(select.body as never)
  const refreshed = select.updates[0] as { components: Row[] }
  const selectMenu = refreshed.components[0]!.toJSON().components[0] as {
    min_values: number
    max_values: number
    options: MenuOption[]
  }
  assert.equal(selectMenu.max_values, 3)
  assert.deepEqual(
    selectMenu.options.map((o) => [o.label, o.default === true]),
    [
      ['A. 性能', true],
      ['B. 安全', false],
      ['C. 兼容', true]
    ]
  )
  assert.ok(!actionsOf(refreshed.components[1])[0]?.disabled)
  const submit = interaction({ customId: `orca:sub:${id}`, messageId: message })
  await account.click(submit.body as never)
  assert.equal(comments[0]!.text, '性能、兼容')
  const edit = submit.edits[0] as { content: string; embeds: Embed[] }
  assert.equal(edit.content, `✅ **已确认**：选哪些风险？\n> 性能、兼容${DONE}`)
})

test('a confirmed card expands into neutral reference embeds without moving its content, and survives restart', async (t) => {
  const { stateDir, account, ask } = await harness(t, {
    text: '请帮我拍板',
    context: '设计背景',
    questions: threeQuestions
  })
  const { message, id, group } = await ask()
  const submit = interaction({ customId: `orca:rec:${id}`, messageId: message })
  await account.click(submit.body as never)
  const collapsed = (submit.edits[0] as { content: string }).content
  const expand = interaction({ customId: `orca:exp:${id}:1`, messageId: message })
  await account.click(expand.body as never)
  assert.equal(expand.deferred(), 0)
  const opened = expand.updates[0] as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(opened.content, collapsed)
  assert.deepEqual(opened.embeds, [
    { color: 0x4e5058, description: '设计背景' },
    {
      color: 0x4e5058,
      title: 'Q1 · 用哪个方案？',
      description: '**A.** ✓ 方案 A — 快速上线 · `★推荐`\n**B.** 方案 B — 更稳妥'
    },
    {
      color: 0x4e5058,
      title: 'Q2 · 什么时候发布？',
      description: '**A.** 今天 — 立即发布\n**B.** ✓ 明天 — 先观察一天 · `★推荐`'
    },
    {
      color: 0x4e5058,
      title: 'Q3 · 要不要通知用户？',
      description: '**A.** ✓ 通知 — 发布公告 · `★推荐`\n**B.** 不通知'
    }
  ])
  const collapse = actionsOf(opened.components[0])[0]!
  assert.deepEqual([collapse.label, collapse.custom_id], ['收起', `orca:exp:${id}:0`])

  const close = interaction({ customId: `orca:exp:${id}:0`, messageId: message })
  await account.click(close.body as never)
  const closed = close.updates[0] as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(closed.content, collapsed)
  assert.deepEqual(closed.embeds, [])
  assert.equal(actionsOf(closed.components[0])[0]?.label, '原问题')

  const reloaded = new State(stateDir)
  try {
    const archive = reloaded.getArchive(id)
    assert.ok(archive)
    assert.equal(archive.groupId, group)
    assert.deepEqual(archive.selected, [['方案 A'], ['明天'], ['通知']])
  } finally {
    reloaded.close()
  }
})

test('an answer given in Orca settles the card with a pointer to the echoed reply', async (t) => {
  const { account, sync, edits, group } = await harness(t, {
    text: '请帮我拍板',
    context: '设计背景',
    questions: threeQuestions,
    events: [
      {
        events: [
          {
            id: 1,
            kind: 'commented',
            actor: { kind: 'bot' },
            data: { text: '请帮我拍板', ask: { context: '设计背景', questions: threeQuestions } }
          }
        ]
      },
      {
        events: [
          { id: 2, kind: 'commented', actor: { kind: 'owner' }, data: { text: '按方案 A 执行' } }
        ]
      }
    ]
  })
  await sync({ ...item, lastEventId: 1, status: 'needs_you', questionEvent: 1 })
  const message = account.api.state.sent(`ask:${group}`)
  assert.ok(message)
  await sync({ ...item, lastEventId: 2, status: 'working', questionEvent: null })
  const edit = edits[0]!
  const body = edit.body as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(edit.message, message)
  assert.equal(body.content, '✅ **已确认**：请帮我拍板\n-# 在 Orca 确认 · 回复见上条')
  assert.deepEqual(body.embeds, [])
  const expand = actionsOf(body.components[0])[0]!
  assert.equal(expand.custom_id, `orca:exp:${cardId(group)}:1`)
  assert.equal(account.api.state.getArchiveByGroup(group)?.origin, 'orca')

  const open = interaction({ customId: expand.custom_id, messageId: message })
  await account.click(open.body as never)
  const opened = open.updates[0] as { content: string; embeds: Embed[] }
  assert.equal(opened.content, body.content)
  assert.equal(
    opened.embeds[1]?.description,
    '**A.** 方案 A — 快速上线 · `★推荐`\n**B.** 方案 B — 更稳妥'
  )
})
