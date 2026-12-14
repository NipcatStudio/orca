import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ButtonStyle, MessageFlags } from 'discord.js'
import { harness, actionsOf, HEAD, type Row, type Embed } from './cards-fixture.ts'
test('a single short question sends plain text and emoji-free buttons with only the recommendation Primary', async (t) => {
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
  assert.equal(body.content, `${HEAD}用哪个方案？\n-# 也可以直接回复本帖`)
  assert.deepEqual(body.embeds, [])
  assert.deepEqual(
    body.components.flatMap((row) => actionsOf(row).map((a) => [a.label, a.style])),
    [
      ['方案 A', ButtonStyle.Primary],
      ['方案 B', ButtonStyle.Secondary]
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
  assert.match(description, /^\*\*很长的方案名称/)
  assert.match(description, /\n\*\*方案 B\*\*$/)
})
