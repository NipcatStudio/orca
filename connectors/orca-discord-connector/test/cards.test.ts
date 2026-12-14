import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ButtonStyle, ComponentType, MessageFlags } from 'discord.js'
import { Account } from '../src/account.ts'
import { cardId, groupFor } from '../src/buttons.ts'
import type { Config, Item } from '../src/config.ts'
import { State } from '../src/state.ts'
import { syncTopic } from '../src/topics.ts'
import { testHost } from './host.ts'

const OWNER = '300000000000000000'
const THREAD = 'thread-1'

const item: Item = {
  uid: 'u',
  ownerBotId: 'b',
  number: 1,
  chatId: 'c',
  status: 'needs_you',
  title: 'Example',
  description: null,
  source: { kind: 'chat', title: null },
  doneMeans: null,
  questionEvent: 1,
  waitEvent: null,
  snoozedUntil: null,
  lastEventId: 1,
  lastActivityAt: 1,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null
}

const config: Config = {
  guildId: '100000000000000000',
  forumId: '200000000000000000',
  ownerIds: [OWNER],
  defaultInboundLaneId: '',
  enabled: true,
  allowWrites: false,
  watchedChannelIds: [],
  watchedIncludeBots: true,
  streamProgress: 'status',
  defaultTopicAgent: '',
  defaultTopicModel: '',
  defaultTopicEffort: ''
}

type InteractionOptions = {
  customId: string
  channelId?: string
  messageId: string
  values?: string[]
}
function interaction(options: InteractionOptions) {
  const edits: Record<string, unknown>[] = []
  const updates: Record<string, unknown>[] = []
  const replies: Record<string, unknown>[] = []
  let deferred = 0
  const body = {
    customId: options.customId,
    user: { id: OWNER },
    channelId: options.channelId ?? THREAD,
    ...(options.values ? { values: options.values } : {}),
    message: { id: options.messageId, author: { id: 'self' } },
    async deferUpdate() {
      deferred++
    },
    async editReply(value: Record<string, unknown>) {
      edits.push(value)
    },
    async update(value: Record<string, unknown>) {
      updates.push(value)
    },
    async reply(value: Record<string, unknown>) {
      replies.push(value)
    },
    async followUp() {}
  }
  return { body, edits, updates, replies, deferred: () => deferred }
}

type Row = { toJSON(): { components: Record<string, unknown>[] } }
type Embed = {
  title?: string
  description?: string
  color?: number
  author?: { name?: string }
  fields?: { name: string; value: string; inline?: boolean }[]
  footer?: { text?: string }
}

async function harness(
  t: TestContext,
  input: {
    text: string
    context?: string
    questions: unknown[]
    events?: Record<string, unknown>[]
  }
) {
  const dir = await mkdtemp(join(tmpdir(), 'cards-'))
  const comments: Record<string, unknown>[] = []
  let round = 0
  const host = testHost(t, {
    async call(name, params) {
      if (name === 'channel.seam.readMute') {
        return { muted: false }
      }
      if (name === 'channel.botItems.events') {
        const scripted = input.events?.[round++]
        if (scripted) {
          return { events: scripted.events }
        }
        return {
          events: [
            {
              id: 1,
              kind: 'commented',
              actor: { kind: 'bot' },
              data: {
                text: input.text,
                ask: {
                  ...(input.context !== undefined ? { context: input.context } : {}),
                  questions: input.questions
                }
              }
            }
          ]
        }
      }
      if (name === 'channel.botItems.get') {
        return { item: { ...item, status: 'needs_you', questionEvent: 1 } }
      }
      if (name === 'channel.botItems.comment') {
        comments.push(params)
        return { ok: true }
      }
      throw new Error(`Unexpected ${name}`)
    }
  })
  const account = new Account(
    host,
    'b',
    config,
    dir,
    'rev',
    () => {},
    () => {}
  )
  t.after(async () => {
    await account.close()
    await rm(dir, { recursive: true, force: true })
  })
  Object.defineProperty(account.api.client, 'user', { value: { id: 'self' }, writable: true })
  const sent: Record<string, unknown>[] = []
  const edits: { channel: string; message: string; body: Record<string, unknown> }[] = []
  let counter = 0
  account.api.create = async () => THREAD
  account.api.update = async () => 'root-1'
  account.api.archive = async () => {}
  account.api.react = async () => {}
  account.api.send = async (channel, key, body) => {
    const id = `m${++counter}`
    account.api.state.remember(key, id, channel)
    sent.push(body as Record<string, unknown>)
    return id
  }
  account.api.edit = async (channel, message, body) => {
    edits.push({ channel, message, body: body as Record<string, unknown> })
  }
  account.api.editCard = async (channel, message, build) => {
    edits.push({ channel, message, body: build(false) as Record<string, unknown> })
  }
  const sync = (row: Item) =>
    syncTopic(account.api.state, account.api as never, host, 'account', [OWNER], row)
  const group = groupFor(`account:${THREAD}`, { uid: 'u', question: '1' })
  const ask = async () => {
    await sync({ ...item, lastEventId: 1, status: 'needs_you', questionEvent: 1 })
    const message = account.api.state.sent(`ask:${group}`)
    assert.ok(message)
    return { message, id: cardId(group), group }
  }
  const stateDir = join(dir, account.key.slice(account.key.indexOf(':') + 1))
  return { dir, stateDir, account, comments, sent, edits, sync, ask, group }
}

const threeQuestions = [
  {
    prompt: '用哪个方案？',
    recommended: 0,
    options: [
      { label: '方案 A', detail: '快速上线' },
      { label: '方案 B', detail: '更稳妥' }
    ]
  },
  {
    prompt: '什么时候发布？',
    recommended: 1,
    options: [
      { label: '今天', detail: '立即发布' },
      { label: '明天', detail: '先观察一天' }
    ]
  },
  {
    prompt: '要不要通知用户？',
    recommended: 0,
    options: [{ label: '通知', detail: '发布公告' }, { label: '不通知' }]
  }
]

type Action = { label: string; style: number; custom_id: string; disabled?: boolean }
type MenuOption = { label: string; description?: string; default?: boolean; emoji?: unknown }
const actionsOf = (row: Row | undefined) => (row?.toJSON().components ?? []) as Action[]
const HEAD = `<@${OWNER}> 需要你拍板：`
const DONE = '\n-# 在 Discord 选择 · 已同步回 Orca'

test('a three-question ask renders a slim card: question + recommendation fields, numbered menus, one Primary submit', async (t) => {
  const { sent, ask } = await harness(t, {
    text: '请帮我拍板',
    context: '设计背景\n\n1. 用哪个方案？\n   - 方案 A\n   - 方案 B',
    questions: threeQuestions
  })
  const { id } = await ask()
  assert.equal(sent.length, 1)
  const body = sent[0] as { content: string; embeds: Embed[]; components: Row[] }
  assert.equal(body.content, `${HEAD}请帮我拍板`)
  assert.deepEqual(body.embeds, [
    {
      color: 0xf97316,
      description: '设计背景',
      fields: [
        { name: '1 · 用哪个方案？', value: '推荐：方案 A', inline: false },
        { name: '2 · 什么时候发布？', value: '推荐：明天', inline: false },
        { name: '3 · 要不要通知用户？', value: '推荐：通知', inline: false }
      ],
      footer: { text: '也可以直接回复本帖' }
    }
  ])
  assert.equal(body.components.length, 4)
  for (const [index, row] of body.components.slice(0, 3).entries()) {
    const menu = row.toJSON().components[0]!
    assert.equal(menu.type, ComponentType.StringSelect)
    assert.equal(menu.custom_id, `orca:sel:${id}:${index}`)
  }
  const first = body.components[0]!.toJSON().components[0] as { options: MenuOption[] }
  assert.deepEqual(
    first.options.map((o) => [o.label, o.description, o.default === true, o.emoji]),
    [
      ['1 · 方案 A', '推荐 · 快速上线', true, undefined],
      ['1 · 方案 B', '更稳妥', false, undefined]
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
  assert.equal(refreshed.content, `${HEAD}请帮我拍板`)
  assert.equal(refreshed.embeds[0]?.fields?.[1]?.value, '推荐：明天')
  const menu = refreshed.components[1]!.toJSON().components[0] as { options: MenuOption[] }
  assert.deepEqual(
    menu.options.map((o) => [o.label, o.default === true]),
    [
      ['2 · 今天', true],
      ['2 · 明天', false]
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
  assert.deepEqual(asked.embeds[0]?.fields, [
    { name: '1 · 选哪些风险？', value: '可多选', inline: false }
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
      ['1 · 性能', true],
      ['1 · 安全', false],
      ['1 · 兼容', true]
    ]
  )
  assert.ok(!actionsOf(refreshed.components[1])[0]?.disabled)
  const submit = interaction({ customId: `orca:sub:${id}`, messageId: message })
  await account.click(submit.body as never)
  assert.equal(comments[0]!.text, '性能、兼容')
  const edit = submit.edits[0] as { content: string; embeds: Embed[] }
  assert.equal(edit.content, `✅ **已确认**：选哪些风险？\n> 性能、兼容${DONE}`)
})

test('a confirmed card expands into a neutral reference embed without moving its content, and survives restart', async (t) => {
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
    {
      color: 0x4e5058,
      description: '设计背景',
      fields: [
        { name: '1 · 用哪个方案？', value: '**✓ 方案 A**（推荐）\n方案 B', inline: false },
        { name: '2 · 什么时候发布？', value: '今天\n**✓ 明天**（推荐）', inline: false },
        { name: '3 · 要不要通知用户？', value: '**✓ 通知**（推荐）\n不通知', inline: false }
      ]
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
  assert.equal(opened.embeds[0]?.fields?.[0]?.value, '方案 A（推荐）\n方案 B')
})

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
