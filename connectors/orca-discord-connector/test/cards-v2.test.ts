import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ButtonStyle, ComponentType as CT } from 'discord.js'
import { budget } from '../src/buttons.ts'
import { record } from '../src/messages.ts'
import {
  OWNER,
  DONE,
  type Payload,
  item,
  threeQuestions,
  assertV2,
  click,
  harness
} from './cards-v2-fixture.ts'

test('a V2 form puts compact toggle buttons directly below each question with separators inside one orange container', async (t) => {
  const { sent, ask } = await harness(t, { context: '设计背景', questions: threeQuestions })
  const { id } = await ask()
  const body = sent[0]
  assertV2(body)
  assert.deepEqual(body.components[0], {
    type: CT.TextDisplay,
    content: `<@${OWNER}> 需要你拍板 · 共 3 题`
  })
  const box = body.components[1]!
  assert.equal(box.type, CT.Container)
  assert.equal(box.accent_color, 0xf97316)
  const inner = box.components!
  assert.deepEqual(
    inner.map((node) => node.type),
    [10, 14, 10, 1, 14, 10, 1, 14, 10, 1, 14, 1]
  )
  assert.equal(inner[0]!.content, '### 请帮我拍板\n设计背景\n-# 也可以直接回复本帖')
  assert.equal(
    inner[2]!.content,
    '**Q1 · 用哪个方案？**\n**A.** 方案 A — 快速上线 · `推荐`\n**B.** 方案 B — 更稳妥'
  )
  assert.deepEqual(
    inner[3]!.components!.map((btn) => [btn.type, btn.label, btn.style, btn.custom_id]),
    [
      [CT.Button, '✓ A（推荐）', ButtonStyle.Primary, `orca:opt:${id}:0:0`],
      [CT.Button, 'B', ButtonStyle.Secondary, `orca:opt:${id}:0:1`]
    ]
  )
  assert.equal(inner[5]!.content, '**Q2 · 什么时候发布？**\n**A.** 今天\n**B.** 明天 · `推荐`')
  assert.deepEqual(
    inner[6]!.components!.map((btn) => [btn.label, btn.style, btn.custom_id]),
    [
      ['A', ButtonStyle.Secondary, `orca:opt:${id}:1:0`],
      ['✓ B（推荐）', ButtonStyle.Primary, `orca:opt:${id}:1:1`]
    ]
  )
  const submit = inner[11]!.components![0]!
  assert.deepEqual(
    [submit.label, submit.style, submit.custom_id],
    ['按推荐提交', ButtonStyle.Primary, `orca:rec:${id}`]
  )
  assert.ok(budget(body.components).count <= 40)
})

test('V2 button toggle, submit, expand and collapse each stay V2 with a single round trip', async (t) => {
  const { account, ask, comments } = await harness(t, {
    context: '设计背景',
    questions: threeQuestions
  })
  const { message, id } = await ask()
  const pick = click(`orca:opt:${id}:1:0`, message, true)
  await account.click(pick.body as never)
  assert.equal(pick.deferred(), 0)
  const refreshed = pick.updates[0]
  assertV2(refreshed)
  const inner = refreshed.components[1]!.components!
  assert.deepEqual(
    inner[6]!.components!.map((btn) => [btn.label, btn.style]),
    [
      ['✓ A', ButtonStyle.Primary],
      ['B（推荐）', ButtonStyle.Secondary]
    ]
  )
  assert.equal(inner[11]!.components![0]!.label, '确认提交')
  assert.equal(inner[11]!.components![0]!.style, ButtonStyle.Primary)

  const submit = click(`orca:sub:${id}`, message, true)
  await account.click(submit.body as never)
  assert.equal(
    comments[0]!.text,
    '用哪个方案？ → 方案 A\n什么时候发布？ → 今天\n要不要通知用户？ → 通知'
  )
  const done = submit.edits[0]
  assertV2(done)
  const summary = `✅ **已确认**：请帮我拍板\n> 用哪个方案？ → 方案 A\n> 什么时候发布？ → 今天\n> 要不要通知用户？ → 通知${DONE}`
  const collapsed = [
    {
      type: CT.Container,
      components: [
        {
          type: CT.Section,
          components: [{ type: CT.TextDisplay, content: summary }],
          accessory: {
            type: CT.Button,
            style: ButtonStyle.Secondary,
            label: '原问题',
            custom_id: `orca:exp:${id}:1`
          }
        }
      ]
    }
  ]
  assert.deepEqual(done.components, collapsed)

  const open = click(`orca:exp:${id}:1`, message, true)
  await account.click(open.body as never)
  assert.equal(open.deferred(), 0)
  const opened = open.updates[0]
  assertV2(opened)
  const box = opened.components[0]!
  assert.equal(box.accent_color, 0x4e5058)
  assert.deepEqual(
    box.components!.map((node) => node.type),
    [10, 14, 10, 14, 10, 14, 10, 14, 10, 1]
  )
  assert.equal(box.components![0]!.content, summary)
  assert.equal(box.components![2]!.content, '设计背景')
  assert.equal(
    box.components![4]!.content,
    '**Q1 · 用哪个方案？**\n**A.** ✓ 方案 A — 快速上线 · `推荐`\n**B.** 方案 B — 更稳妥'
  )
  assert.deepEqual(
    [box.components![9]!.components![0]!.label, box.components![9]!.components![0]!.custom_id],
    ['收起', `orca:exp:${id}:0`]
  )

  const close = click(`orca:exp:${id}:0`, message, true)
  await account.click(close.body as never)
  assert.equal(close.deferred(), 0)
  assertV2(close.updates[0])
  assert.deepEqual(close.updates[0].components, collapsed)
})

test('a V2 single question lists options as sections with a select button and confirms in place', async (t) => {
  const { account, sent, ask, comments } = await harness(t, {
    questions: [
      {
        prompt: '用哪个方案？',
        options: [
          { label: '方案 A', detail: '快速上线', recommended: true },
          { label: '方案 B', detail: '更稳妥' }
        ]
      }
    ]
  })
  const { message } = await ask()
  const body = sent[0]
  assertV2(body)
  const inner = body.components[1]!.components!
  assert.equal(inner[0]!.content, '### 用哪个方案？\n-# 也可以直接回复本帖')
  assert.deepEqual(
    inner.slice(2).map((node) => node.type),
    [CT.Section, CT.Separator, CT.Section]
  )
  assert.deepEqual(
    inner
      .filter((node) => node.type === CT.Section)
      .map((node) => [
        node.type,
        node.components![0]!.content,
        node.accessory!.label,
        node.accessory!.style
      ]),
    [
      [CT.Section, '**A.** 方案 A — 快速上线 · `推荐`', '选 A', ButtonStyle.Primary],
      [CT.Section, '**B.** 方案 B — 更稳妥', '选 B', ButtonStyle.Secondary]
    ]
  )
  const choose = click(inner[2]!.accessory!.custom_id!, message, true)
  await account.click(choose.body as never)
  assert.equal(comments[0]!.text, '方案 A')
  const done = choose.edits[0]
  assertV2(done)
  assert.equal(
    done.components[0]!.components![0]!.components![0]!.content,
    `✅ **已确认**：用哪个方案？\n> 方案 A${DONE}`
  )
})

test('an Orca-side answer settles V2 cards as V2 and classic cards as classic', async (t) => {
  const { settled, sync } = await harness(t, {
    questions: threeQuestions,
    reply: '按方案 A 执行'
  })
  await sync(item)
  await sync({ ...item, lastEventId: 2, status: 'working', questionEvent: null })
  const { v2, classic } = settled[0]!
  assertV2(v2)
  const section = v2.components[0]!.components![0]!
  assert.equal(
    section.components![0]!.content,
    '✅ **已确认**：请帮我拍板\n-# 在 Orca 确认 · 回复见上条'
  )
  assert.equal(section.accessory!.label, '原问题')
  const legacy = classic as { content: string; embeds: unknown[]; flags?: number }
  assert.equal(legacy.content, section.components![0]!.content)
  assert.deepEqual(legacy.embeds, [])
  assert.equal(legacy.flags, undefined)
})

test('a large list uses one V2 select and falls back to bounded classic embed if the text cannot fit', async (t) => {
  const many = Array.from({ length: 20 }, (_, i) => ({ label: `选项 ${i + 1}` }))
  const wide = Array.from({ length: 10 }, (_, i) => ({
    label: `${i}${'长'.repeat(199)}`,
    detail: '说'.repeat(200)
  }))
  const normal = await harness(t, { questions: [{ prompt: '选哪个？', options: many }] })
  await normal.ask()
  const card = normal.sent[0]
  assertV2(card)
  const inner = card.components[1]!.components!
  assert.equal(inner[3]?.components?.[0]?.options?.[19]?.label, 'T')
  assert.equal(inner[3]?.components?.[0]?.options?.[19]?.description, undefined)
  assert.ok(inner[2]?.content?.endsWith('\n**T.** 选项 20'))
  assert.ok(budget(card.components).count <= 40)
  const { sent, ask } = await harness(t, { questions: [{ prompt: '选哪个？', options: wide }] })
  await ask()
  const body = record(sent[0])
  assert.equal(body.flags, undefined)
  assert.equal(typeof body.content, 'string')
  assert.ok(Array.isArray(body.embeds))
  const list = String(record(body.embeds[0]).description)
  assert.ok(list.length <= 4096)
  assert.equal(list.split('\n').length, 10)
  const sections = Array.from({ length: 13 }, () => ({
    type: CT.Section,
    components: [{ type: CT.TextDisplay, content: 'x' }],
    accessory: { type: CT.Button }
  }))
  assert.deepEqual(budget(sections), { count: 39, chars: 13 })
})

test('Discord 50035 on a V2 card resends the classic card under the same key and logs a redacted note', async (t) => {
  const reject = Object.assign(new Error('Invalid Form Body secret-token'), {
    code: 50035,
    status: 400
  })
  const { sent, logs, ask } = await harness(t, { questions: threeQuestions, reject })
  await ask()
  assert.equal(sent.length, 1)
  const body = sent[0] as Payload
  assert.equal(body.flags, undefined)
  assert.equal(body.content, `<@${OWNER}> 需要你拍板（共 3 题）：请帮我拍板`)
  assert.ok(logs.some((line) => line.includes('card v2 fallback') && line.includes('50035')))
  assert.ok(logs.every((line) => !line.includes('secret-token')))

  const denied = await harness(t, {
    questions: threeQuestions,
    reject: { status: 403, code: 50013 }
  })
  await assert.rejects(denied.ask())
  assert.equal(denied.sent.length, 0)
})

test('legacy classic cards keep classic edits under the V2 setting, and V2 cards stay V2 under classic', async (t) => {
  const modern = await harness(t, { context: '设计背景', questions: threeQuestions })
  const { message, id } = await modern.ask()
  const legacy = click(`orca:sel:${id}:0`, message, false, ['1'])
  await modern.account.click(legacy.body as never)
  const update = legacy.updates[0] as Payload
  assert.equal(update.flags, undefined)
  assert.equal(update.content, `<@${OWNER}> 需要你拍板（共 3 题）：请帮我拍板\n设计背景`)
  assert.equal((update.embeds as unknown[]).length, 3)

  const classic = await harness(t, { style: 'classic', questions: threeQuestions })
  const card = await classic.ask()
  assert.equal(typeof (classic.sent[0] as Payload).content, 'string')
  const v2 = click(`orca:sel:${card.id}:0`, card.message, true, ['1'])
  await classic.account.click(v2.body as never)
  assertV2(v2.updates[0])
})

test('a complete single question keeps its archive but omits the toggle after separate background', async (t) => {
  const { settled, sync, sent } = await harness(t, {
    context: '第一段\n\n第二段',
    questions: [{ prompt: '可以发布吗？', options: [{ label: '可以' }, { label: '不可以' }] }],
    reply: '可以'
  })
  await sync(item)
  assert.equal(sent.length, 2)
  await sync({ ...item, lastEventId: 2, status: 'working', questionEvent: null })
  const { v2, classic } = settled[0]!
  assertV2(v2)
  const content = '✅ **已确认**：可以发布吗？\n-# 在 Orca 确认 · 回复见上条'
  assert.deepEqual(v2.components, [
    { type: CT.Container, components: [{ type: CT.TextDisplay, content }] }
  ])
  assert.deepEqual(classic, { content, embeds: [], components: [] })
})
