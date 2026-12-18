import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ActionRowBuilder, ButtonStyle, MessageFlags } from 'discord.js'
import { record } from '../src/messages.ts'
import { askView, buttons, fits } from '../src/buttons.ts'
import { harness, actionsOf, HEAD, interaction, type Row, type Embed } from './cards-fixture.ts'
import type { Account } from '../src/account.ts'

function dispatch(account: Account, event: ReturnType<typeof interaction>) {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the offline fixture supplies the interaction fields and reply methods used by the card handlers.
  return account.click(event.body as unknown as Parameters<Account['click']>[0])
}

test('classic and V2 budgets keep every ordinal and recommendation even for astral text', () => {
  const choices = Array.from({ length: 5 }, (_, i) => ({
    label: '𠮷'.repeat(1200),
    recommended: i === 4
  }))
  const context = '段'.repeat(280)
  const view = askView({
    mention: '',
    prompt: '方案',
    context,
    questions: [],
    choices,
    form: false
  })
  assert.ok(view.content.includes(context))
  const description = view.embeds[0]!.description!
  assert.ok(description.length <= 4096)
  assert.equal(Buffer.from(description).toString(), description)
  assert.equal(description.split('\n').length, 5)
  assert.ok(description.endsWith(' · `推荐`'))
  const { rows } = buttons('group', choices)
  assert.equal(rows.length, 1)
  assert.deepEqual(
    rows[0]!.toJSON().components.map((c) => ('label' in c ? c.label : undefined)),
    ['选 A', '选 B', '选 C', '选 D', '选 E（推荐）']
  )
  const nodes = Array.from({ length: 40 }, () => ({ type: 10, content: 'x'.repeat(100) }))
  assert.ok(fits(nodes))
  assert.ok(!fits([...nodes, { type: 14 }]))
  assert.ok(!fits([{ type: 10, content: '𠮷'.repeat(2001) }]))
})

test('a short question keeps compact lettered buttons without repeating option text', async (t) => {
  const { sent, ask } = await harness(t, {
    text: '请确认',
    questions: [
      {
        prompt: '用哪个方案？',
        options: [{ label: '方案 A', recommended: true }, { label: '方案 B' }]
      }
    ]
  })
  await ask()
  const body = sent[0] as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(body.content, `${HEAD}用哪个方案？`)
  assert.equal(body.embeds[0]?.description, '**A.** 方案 A · `推荐`\n**B.** 方案 B')
  assert.deepEqual(
    body.components.flatMap((row) => actionsOf(row).map((a) => [a.label, a.style])),
    [
      ['选 A（推荐）', ButtonStyle.Primary],
      ['选 B', ButtonStyle.Secondary]
    ]
  )
})

test('a long background goes out as silent text before a card that lists only the options', async (t) => {
  const longLabel = '很长的方案名称'.repeat(20)
  const context = '背景说明'.repeat(600)
  const { sent, ask } = await harness(t, {
    text: '请确认',
    context,
    questions: [
      {
        prompt: '用哪个方案？',
        options: [{ label: longLabel, recommended: true }, { label: '方案 B' }]
      }
    ]
  })
  await ask()
  assert.equal(sent.length, 3)
  const background = sent.slice(0, 2) as { content: string; flags: number }[]
  assert.equal(background.map((part) => part.content).join(''), context)
  for (const part of background) {
    assert.equal(part.flags, MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications)
  }
  const card = sent[2] as { content: string; embeds: Embed[] }
  assert.equal(card.content, `${HEAD}用哪个方案？`)
  const description = String(card.embeds[0]?.description)
  assert.ok(!description.includes('背景说明'))
  assert.equal(description, `**A.** ${longLabel} · \`推荐\`\n**B.** 方案 B`)
  assert.equal(card.embeds[0]?.footer?.text, '背景见上条 · 也可以直接回复本帖')
})

test('a single long option compacts the entire row without changing the original answer', async (t) => {
  const options = [
    { label: '稍后' },
    { label: '先完成全部核对再继续发布', recommended: true },
    { label: '取消' }
  ]
  const { sent, ask, account, comments } = await harness(t, {
    text: '发布方式',
    questions: [{ prompt: '发布方式', options }]
  })
  const { message } = await ask()
  const card = sent[0]!
  assert.ok(Array.isArray(card.components) && Array.isArray(card.embeds))
  assert.equal(card.components.length, 1)
  const buttons = actionsOf(card.components[0])
  assert.deepEqual(
    buttons.map((b) => b.label),
    ['选 A', '选 B（推荐）', '选 C']
  )
  assert.equal(buttons[1]!.style, ButtonStyle.Primary)
  assert.equal(
    record(card.embeds[0]).description,
    '**A.** 稍后\n**B.** 先完成全部核对再继续发布 · `推荐`\n**C.** 取消'
  )
  const click = interaction({ customId: buttons[1]!.custom_id, messageId: message })
  await dispatch(account, click)
  assert.equal(comments[0]!.text, '先完成全部核对再继续发布')
  assert.deepEqual(click.edits[0]?.components, [])
})

test('six options use a lettered select that submits the sixth original label', async (t) => {
  const options = Array.from({ length: 6 }, (_, i) => ({
    label: `方案 ${i + 1}`,
    recommended: i === 2
  }))
  const { sent, ask, account, comments } = await harness(t, {
    text: '选择方案',
    questions: [{ prompt: '选择方案', options }]
  })
  const { message, id } = await ask()
  const card = sent[0]!
  assert.ok(Array.isArray(card.components) && Array.isArray(card.embeds))
  assert.equal(card.components.length, 2)
  const row = card.components[0]
  assert.ok(row instanceof ActionRowBuilder)
  const menu = record(row.toJSON().components[0])
  assert.ok(Array.isArray(menu.options))
  assert.equal(record(menu.options[2]).label, 'C（推荐）')
  assert.equal(record(menu.options[2]).description, undefined)
  assert.equal(record(menu.options[5]).label, 'F')
  assert.equal(record(menu.options[5]).value, '5')
  const description = String(record(card.embeds[0]).description)
  assert.equal(description.split('\n').length, 6)
  const select = interaction({ customId: `orca:sel:${id}:0`, messageId: message, values: ['5'] })
  await dispatch(account, select)
  const submit = interaction({ customId: `orca:sub:${id}`, messageId: message })
  await dispatch(account, submit)
  assert.equal(comments[0]?.text, '方案 6')
})
