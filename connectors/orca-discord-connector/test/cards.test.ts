import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ButtonStyle, ComponentType } from 'discord.js'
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

test('a three-question ask renders one compact embed, recommended menus and one form button', async (t) => {
  const { sent, ask } = await harness(t, {
    text: '请帮我拍板',
    context: '设计背景\n\n1. 用哪个方案？\n   - 方案 A\n   - 方案 B',
    questions: threeQuestions
  })
  const { id } = await ask()
  const body = sent[0] as { embeds: Embed[]; components: Row[] }
  assert.equal(body.embeds.length, 1)
  const embed = body.embeds[0]!
  assert.equal(embed.color, 0xf97316)
  assert.equal(embed.author?.name, '🟠 待你决定')
  assert.equal(embed.title, undefined)
  assert.equal(embed.description, '设计背景')
  assert.deepEqual(embed.fields, [
    {
      name: '1. 用哪个方案？',
      value: '⭐ 方案 A — 快速上线\n· 方案 B — 更稳妥',
      inline: false
    },
    {
      name: '2. 什么时候发布？',
      value: '· 今天 — 立即发布\n⭐ 明天 — 先观察一天',
      inline: false
    },
    { name: '3. 要不要通知用户？', value: '⭐ 通知 — 发布公告\n· 不通知', inline: false }
  ])
  assert.equal(embed.footer?.text, '下拉可切换，点按钮提交或直接回复')
  assert.ok(!JSON.stringify(embed).includes('问题 1/3'))
  assert.equal(body.components.length, 4)
  for (const [index, row] of body.components.slice(0, 3).entries()) {
    const menu = row.toJSON().components[0]!
    assert.equal(menu.type, ComponentType.StringSelect)
    assert.equal(menu.custom_id, `orca:sel:${id}:${index}`)
  }
  const first = body.components[0]!.toJSON().components[0] as {
    options: { label: string; description?: string; default?: boolean; emoji?: { name?: string } }[]
  }
  assert.equal(first.options.length, 2)
  assert.equal(first.options[0]?.label, '方案 A')
  assert.equal(first.options[0]?.description, '快速上线')
  assert.equal(first.options[0]?.default, true)
  assert.equal(first.options[0]?.emoji?.name, '⭐')
  assert.ok(!first.options[1]?.default)
  const actions = body.components[3]!.toJSON().components as {
    label: string
    style: number
    custom_id: string
    disabled?: boolean
  }[]
  assert.deepEqual(
    actions.map((action) => [action.label, action.style, action.custom_id]),
    [['⭐ 确认推荐方案', ButtonStyle.Primary, `orca:rec:${id}`]]
  )
  assert.ok(!actions[0]?.disabled)
})

test('selecting a dropdown stages it, and submit posts prompt → label answers then shows an expandable green card', async (t) => {
  const { account, ask, comments, group } = await harness(t, {
    text: '请帮我拍板',
    context: '设计背景',
    questions: threeQuestions
  })
  const { message, id } = await ask()
  const select = interaction({
    customId: `orca:sel:${id}:1`,
    messageId: message,
    values: ['0']
  })
  await account.click(select.body as never)
  assert.equal(select.deferred(), 0)
  const refreshed = select.updates[0] as { embeds: Embed[]; components: Row[] }
  assert.equal(refreshed.embeds.length, 1)
  assert.equal(refreshed.embeds[0]?.color, 0xf97316)
  assert.equal(refreshed.embeds[0]?.author?.name, '🟠 待你决定')
  const menu = refreshed.components[1]!.toJSON().components[0] as {
    options: { label: string; default?: boolean }[]
  }
  assert.equal(menu.options[0]?.label, '今天')
  assert.equal(menu.options[0]?.default, true)
  assert.ok(!menu.options[1]?.default)
  const switched = refreshed.components[3]!.toJSON().components as {
    label: string
    style: number
    custom_id: string
    disabled?: boolean
  }[]
  assert.deepEqual(
    switched.map((action) => [action.label, action.style, action.custom_id]),
    [['✅ 确认选择', ButtonStyle.Success, `orca:sub:${id}`]]
  )
  assert.ok(!switched[0]?.disabled)

  const submit = interaction({ customId: `orca:sub:${id}`, messageId: message })
  await account.click(submit.body as never)
  assert.equal(comments.length, 1)
  assert.equal(
    comments[0]!.text,
    '用哪个方案？ → 方案 A\n什么时候发布？ → 今天\n要不要通知用户？ → 通知'
  )
  assert.equal(comments[0]!.questionId, 'e1')
  assert.equal(comments[0]!.botId, 'b')
  assert.equal(comments[0]!.itemUid, 'u')
  assert.equal(comments[0]!.requestId, `discord:msg:${message}`)
  const edit = submit.edits[0] as { embeds: Embed[]; components: Row[] }
  assert.equal(edit.embeds.length, 1)
  assert.equal(edit.embeds[0]?.author?.name, '✅ 已确认')
  assert.equal(edit.embeds[0]?.color, 0x22c55e)
  assert.equal(edit.embeds[0]?.title, undefined)
  assert.equal(
    edit.embeds[0]?.description,
    '**请帮我拍板**\n**你的选择**：\n用哪个方案？ → 方案 A\n什么时候发布？ → 今天\n要不要通知用户？ → 通知'
  )
  assert.equal(edit.embeds[0]?.footer?.text, '已同步回 Orca · 来自 Discord')
  const expand = edit.components[0]?.toJSON().components[0] as {
    label: string
    custom_id: string
  }
  assert.equal(expand.label, '📄 展开原问题')
  assert.equal(expand.custom_id, `orca:exp:${id}:1`)
  const archive = account.api.state.getArchiveByGroup(group)
  assert.equal(archive?.origin, 'discord')
  assert.equal(archive?.answer, comments[0]!.text)
})

test('the recommended button submits every recommended option in one click', async (t) => {
  const { account, ask, comments } = await harness(t, {
    text: '请帮我拍板',
    context: '设计背景',
    questions: threeQuestions
  })
  const { message, id } = await ask()
  const rec = interaction({ customId: `orca:rec:${id}`, messageId: message })
  await account.click(rec.body as never)
  assert.equal(
    comments[0]!.text,
    '用哪个方案？ → 方案 A\n什么时候发布？ → 明天\n要不要通知用户？ → 通知'
  )
  const edit = rec.edits[0] as { embeds: Embed[] }
  assert.equal(edit.embeds.length, 1)
  assert.equal(edit.embeds[0]?.author?.name, '✅ 已确认')
  assert.equal(edit.embeds[0]?.color, 0x22c55e)
})

test('a multi-select question joins several picks with 、 and asks for a pick when none is staged', async (t) => {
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
  const asked = sent[0] as { embeds: Embed[]; components: Row[] }
  assert.equal(asked.embeds.length, 1)
  assert.equal(asked.embeds[0]?.author?.name, '🟠 待你决定')
  assert.equal(asked.embeds[0]?.fields?.[0]?.name, '1. 选哪些风险？')
  assert.equal(asked.embeds[0]?.fields?.[0]?.value, '（可多选）\n· 性能\n· 安全\n· 兼容')
  const initial = asked.components[1]!.toJSON().components[0] as {
    label: string
    disabled?: boolean
  }
  assert.equal(initial.label, '✅ 确认选择')
  assert.equal(initial.disabled, true)
  const menu = (account.api.state as State).get(`card:${id}`)
  assert.ok(menu)
  const empty = interaction({ customId: `orca:sub:${id}`, messageId: message })
  await account.click(empty.body as never)
  assert.equal(comments.length, 0)
  assert.equal(empty.replies[0]?.content, '请先完成第 1 题的选择')
  assert.equal((empty.replies[0] as { flags?: number })?.flags, 64)

  const select = interaction({
    customId: `orca:sel:${id}:0`,
    messageId: message,
    values: ['2', '0']
  })
  await account.click(select.body as never)
  assert.equal(select.deferred(), 0)
  const refreshed = select.updates[0] as { components: Row[]; embeds: Embed[] }
  assert.equal(refreshed.embeds.length, 1)
  assert.equal(refreshed.embeds[0]?.author?.name, '🟠 待你决定')
  const selectMenu = refreshed.components[0]!.toJSON().components[0] as {
    min_values: number
    max_values: number
    options: { label: string; default?: boolean }[]
  }
  assert.equal(selectMenu.min_values, 1)
  assert.equal(selectMenu.max_values, 3)
  assert.deepEqual(
    selectMenu.options.map((option) => [option.label, option.default === true]),
    [
      ['性能', true],
      ['安全', false],
      ['兼容', true]
    ]
  )
  const action = refreshed.components[1]!.toJSON().components[0] as {
    label: string
    disabled?: boolean
  }
  assert.equal(action.label, '✅ 确认选择')
  assert.ok(!action.disabled)
  const submit = interaction({ customId: `orca:sub:${id}`, messageId: message })
  await account.click(submit.body as never)
  assert.equal(comments[0]!.text, '性能、兼容')
  const edit = submit.edits[0] as { embeds: Embed[] }
  assert.equal(edit.embeds.length, 1)
  assert.equal(edit.embeds[0]?.author?.name, '✅ 已确认')
  assert.equal(edit.embeds[0]?.title, undefined)
  assert.equal(edit.embeds[0]?.description, '**选哪些风险？**\n**你的选择**：性能、兼容')
})

test('a confirmed card expands original context, questions and picks, collapses back, and survives restart', async (t) => {
  const { stateDir, account, ask } = await harness(t, {
    text: '请帮我拍板',
    context: '设计背景',
    questions: threeQuestions
  })
  const { message, id, group } = await ask()
  const submit = interaction({ customId: `orca:sub:${id}`, messageId: message })
  await account.click(submit.body as never)
  const expand = interaction({ customId: `orca:exp:${id}:1`, messageId: message })
  await account.click(expand.body as never)
  assert.equal(expand.deferred(), 0)
  const opened = expand.updates[0] as { embeds: Embed[]; components: Row[] }
  assert.equal(opened.embeds.length, 1)
  const embed = opened.embeds[0]!
  assert.equal(embed.color, 0x22c55e)
  assert.equal(embed.author?.name, '✅ 已确认')
  assert.equal(embed.title, undefined)
  assert.match(String(embed.description), /设计背景/)
  assert.match(String(embed.description), /最终答案/)
  assert.deepEqual(
    embed.fields?.map((field) => field.name),
    ['1. 用哪个方案？', '2. 什么时候发布？', '3. 要不要通知用户？']
  )
  assert.match(String(embed.fields?.[0]?.value), /✅ ⭐ 方案 A — 快速上线（已选）/)
  assert.match(String(embed.fields?.[0]?.value), /· 方案 B — 更稳妥/)
  const collapse = opened.components[0]?.toJSON().components[0] as {
    label: string
    custom_id: string
  }
  assert.equal(collapse.label, '🔼 收起原问题')
  assert.equal(collapse.custom_id, `orca:exp:${id}:0`)

  const close = interaction({ customId: `orca:exp:${id}:0`, messageId: message })
  await account.click(close.body as never)
  assert.equal(close.deferred(), 0)
  const closed = close.updates[0] as { embeds: Embed[]; components: Row[] }
  assert.equal(closed.embeds.length, 1)
  assert.equal(closed.embeds[0]?.author?.name, '✅ 已确认')
  assert.equal(closed.embeds[0]?.title, undefined)
  assert.equal(
    closed.embeds[0]?.description,
    '**请帮我拍板**\n**你的选择**：\n用哪个方案？ → 方案 A\n什么时候发布？ → 明天\n要不要通知用户？ → 通知'
  )
  const reopen = closed.components[0]?.toJSON().components[0] as {
    label: string
    custom_id: string
  }
  assert.equal(reopen.label, '📄 展开原问题')
  assert.equal(reopen.custom_id, `orca:exp:${id}:1`)

  const reloaded = new State(stateDir)
  try {
    const archive = reloaded.getArchive(id)
    assert.ok(archive)
    assert.equal(archive.id, id)
    assert.equal(archive.groupId, group)
    assert.equal((archive.questions as unknown[]).length, 3)
    assert.deepEqual(archive.selected, [['方案 A'], ['明天'], ['通知']])
  } finally {
    reloaded.close()
  }
})

test('an answer given in Orca updates the card in place to a green expandable card', async (t) => {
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
            data: {
              text: '请帮我拍板',
              ask: { context: '设计背景', questions: threeQuestions }
            }
          }
        ]
      },
      {
        events: [
          {
            id: 2,
            kind: 'commented',
            actor: { kind: 'owner' },
            data: { text: '按方案 A 执行' }
          }
        ]
      }
    ]
  })
  await sync({ ...item, lastEventId: 1, status: 'needs_you', questionEvent: 1 })
  const message = account.api.state.sent(`ask:${group}`)
  assert.ok(message)
  await sync({ ...item, lastEventId: 2, status: 'working', questionEvent: null })
  const edit = edits[0]!
  const body = edit.body as { embeds: Embed[]; components: Row[] }
  assert.equal(edit.channel, THREAD)
  assert.equal(edit.message, message)
  assert.equal(body.embeds.length, 1)
  assert.equal(body.embeds[0]?.color, 0x22c55e)
  assert.equal(body.embeds[0]?.author?.name, '✅ 已确认')
  assert.equal(body.embeds[0]?.title, undefined)
  assert.equal(body.embeds[0]?.description, '**请帮我拍板**\n**回复内容**：按方案 A 执行')
  assert.equal(body.embeds[0]?.footer?.text, '双向已同步 · 来自 Orca')
  const expand = body.components[0]?.toJSON().components[0] as {
    label: string
    custom_id: string
  }
  assert.equal(expand.label, '📄 展开原问题')
  assert.equal(expand.custom_id, `orca:exp:${cardId(group)}:1`)
  const archive = account.api.state.getArchiveByGroup(group)
  assert.equal(archive?.origin, 'orca')
  assert.match(String(archive?.answer), /按方案 A 执行/)

  const open = interaction({ customId: expand.custom_id, messageId: message })
  await account.click(open.body as never)
  assert.equal(open.deferred(), 0)
  const opened = open.updates[0] as { embeds: Embed[]; components: Row[] }
  assert.equal(opened.embeds.length, 1)
  assert.equal(opened.embeds[0]?.author?.name, '✅ 已确认')
  assert.equal(opened.embeds[0]?.title, undefined)
  assert.deepEqual(
    opened.embeds[0]?.fields?.map((field) => field.name),
    ['1. 用哪个方案？', '2. 什么时候发布？', '3. 要不要通知用户？']
  )
  assert.match(String(opened.embeds[0]?.fields?.[0]?.value), /⭐ 方案 A — 快速上线/)
  const collapse = opened.components[0]?.toJSON().components[0] as { label: string }
  assert.equal(collapse.label, '🔼 收起原问题')
})

test('a single-question button ask omits untruncated option labels from its body', async (t) => {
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
  const body = sent[0] as { embeds: Embed[]; components: Row[] }
  assert.equal(body.embeds.length, 1)
  const embed = body.embeds[0]!
  assert.equal(embed.author?.name, '🟠 待你决定')
  assert.equal(embed.color, 0xf97316)
  assert.equal(embed.title, undefined)
  assert.equal(embed.description, '**用哪个方案？**')
  assert.equal(embed.fields, undefined)
  assert.equal(embed.footer?.text, '点按钮确认，或直接回复')
  const labels = body.components.flatMap((row) =>
    (row.toJSON().components as { label?: string }[]).map((component) => component.label)
  )
  assert.deepEqual(labels, ['⭐ 1. 方案 A', '2. 方案 B'])
})

test('a contextual single-question ask truncates context and lists only clipped button options', async (t) => {
  const longLabel = '很长的方案名称'.repeat(20)
  const { sent, ask } = await harness(t, {
    text: '请确认',
    context: '背景说明'.repeat(600),
    questions: [
      {
        prompt: '用哪个方案？',
        options: [{ label: longLabel, recommended: true }, { label: '方案 B' }]
      }
    ]
  })
  await ask()
  const body = sent[0] as { embeds: Embed[] }
  assert.equal(body.embeds.length, 1)
  const embed = body.embeds[0]!
  assert.equal(Array.from(String(embed.description)).length, 1500)
  assert.equal(embed.fields?.length, 1)
  assert.equal(embed.fields?.[0]?.name, '用哪个方案？')
  assert.equal(embed.fields?.[0]?.inline, false)
  const value = String(embed.fields?.[0]?.value)
  assert.match(value, /^⭐ 很长的方案名称/)
  assert.match(value, /\n· 方案 B$/)
  assert.ok(!value.includes('1.'))
  assert.ok(value.split('\n').every((line) => Array.from(line).length <= 90))
})

test('long option fields stay inside the 1024 character Discord field limit', async (t) => {
  const options = Array.from({ length: 20 }, (_, index) => ({
    label: `${index + 1}号${'很长的选项说明'.repeat(10)}`,
    ...(index === 0 ? { recommended: true } : {})
  }))
  const { sent, ask } = await harness(t, {
    text: '请选择',
    questions: [{ prompt: '选哪些？', multi: true, options }]
  })
  await ask()
  const body = sent[0] as { embeds: Embed[] }
  const value = String(body.embeds[0]?.fields?.[0]?.value)
  assert.equal(Array.from(value).length, 1024)
  assert.ok(value.endsWith('…'))
  assert.ok(value.split('\n').every((line) => Array.from(line).length <= 90))
})
