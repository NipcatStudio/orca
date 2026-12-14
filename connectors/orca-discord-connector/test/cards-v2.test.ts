import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ButtonStyle,
  ChannelType,
  ComponentType as CT,
  ContainerComponent,
  MessageFlags,
  MessageFlagsBitField
} from 'discord.js'
import { Account } from '../src/account.ts'
import { budget, cardId, doneV2, groupFor } from '../src/buttons.ts'
import type { Config, Item } from '../src/config.ts'
import { Discord } from '../src/discord.ts'
import { parseMessage } from '../src/messages.ts'
import { State } from '../src/state.ts'
import { syncTopic } from '../src/topics.ts'
import { testHost } from './host.ts'

const OWNER = '300000000000000000'
const THREAD = 'thread-1'
const V2 = MessageFlags.IsComponentsV2
const DONE = '\n-# 在 Discord 选择 · 已同步回 Orca'
type Node = {
  type: number
  content?: string
  components?: Node[]
  accessory?: Node
  accent_color?: number
  label?: string
  style?: number
  custom_id?: string
  options?: { label: string; description?: string; default?: boolean }[]
}
type Payload = { flags?: number; components: Node[]; content?: unknown; embeds?: unknown }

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
    options: [{ label: '今天' }, { label: '明天' }]
  },
  { prompt: '要不要通知用户？', recommended: 0, options: [{ label: '通知' }, { label: '不通知' }] }
]

// A V2 payload must never carry content or embeds, not even empty ones.
function assertV2(payload: unknown): asserts payload is Payload {
  const body = payload as Payload
  assert.equal(body.flags, V2)
  assert.ok(!('content' in body) && !('embeds' in body), 'V2 payload leaked content/embeds')
}

function click(customId: string, messageId: string, v2: boolean, values?: string[]) {
  const updates: unknown[] = []
  const edits: unknown[] = []
  let deferred = 0
  const body = {
    customId,
    user: { id: OWNER },
    channelId: THREAD,
    ...(values ? { values } : {}),
    message: {
      id: messageId,
      author: { id: 'self' },
      flags: new MessageFlagsBitField(v2 ? V2 : 0)
    },
    async deferUpdate() {
      deferred++
    },
    async editReply(value: unknown) {
      edits.push(value)
    },
    async update(value: unknown) {
      updates.push(value)
    },
    async reply() {},
    async followUp() {}
  }
  return { body, updates, edits, deferred: () => deferred }
}

async function harness(
  t: TestContext,
  input: {
    questions: unknown[]
    context?: string
    style?: 'classic' | 'v2'
    reject?: unknown
    reply?: string
  }
) {
  const dir = await mkdtemp(join(tmpdir(), 'cards-v2-'))
  const comments: Record<string, unknown>[] = []
  const logs: string[] = []
  let round = 0
  const host = testHost(t, {
    async call(name, params) {
      if (name === 'channel.seam.readMute') {
        return { muted: false }
      }
      if (name === 'channel.botItems.events') {
        const ask = {
          id: 1,
          kind: 'commented',
          actor: { kind: 'bot' },
          data: {
            text: '请帮我拍板',
            ask: { context: input.context ?? '', questions: input.questions }
          }
        }
        const answer = {
          id: 2,
          kind: 'commented',
          actor: { kind: 'owner' },
          data: { text: input.reply }
        }
        return { events: [round++ === 0 ? ask : answer] }
      }
      if (name === 'channel.botItems.get') {
        return { item }
      }
      if (name === 'channel.botItems.comment') {
        comments.push(params)
        return { ok: true }
      }
      throw new Error(`Unexpected ${name}`)
    }
  })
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
    cardStyle: input.style ?? 'v2',
    defaultTopicAgent: '',
    defaultTopicModel: '',
    defaultTopicEffort: ''
  }
  const account = new Account(
    host,
    'b',
    config,
    dir,
    'rev',
    () => {},
    (line) => logs.push(line)
  )
  t.after(async () => {
    await account.close()
    await rm(dir, { recursive: true, force: true })
  })
  Object.defineProperty(account.api.client, 'user', { value: { id: 'self' }, writable: true })
  const sent: unknown[] = []
  const settled: { v2: unknown; classic: unknown }[] = []
  let counter = 0
  account.api.create = async () => THREAD
  account.api.update = async () => 'root-1'
  account.api.archive = async () => {}
  account.api.react = async () => {}
  account.api.send = async (channel, key, body) => {
    if (input.reject && (body as Payload).flags === V2) {
      const error = input.reject
      input.reject = undefined
      throw error
    }
    const id = `m${++counter}`
    account.api.state.remember(key, id, channel)
    sent.push(body)
    return id
  }
  account.api.editCard = async (_channel, _message, build) => {
    settled.push({ v2: build(true), classic: build(false) })
  }
  const sync = (row: Item) =>
    syncTopic(account.api.state, account.api as never, host, 'account', [OWNER], row)
  const group = groupFor(`account:${THREAD}`, { uid: 'u', question: '1' })
  const ask = async () => {
    await sync(item)
    const message = account.api.state.sent(`ask:${group}`)
    assert.ok(message)
    return { message, id: cardId(group) }
  }
  return { account, sent, settled, comments, logs, sync, ask }
}

test('a V2 form puts each question directly above its own select, inside one orange container', async (t) => {
  const { sent, ask } = await harness(t, { context: '设计背景', questions: threeQuestions })
  const { id } = await ask()
  const body = sent[0]
  assertV2(body)
  assert.deepEqual(body.components[0], { type: CT.TextDisplay, content: `<@${OWNER}> 需要你拍板` })
  const box = body.components[1]!
  assert.equal(box.type, CT.Container)
  assert.equal(box.accent_color, 0xf97316)
  const inner = box.components!
  assert.deepEqual(
    inner.map((node) => node.type),
    [10, 14, 10, 1, 10, 1, 10, 1, 14, 1]
  )
  assert.equal(inner[0]!.content, '### 请帮我拍板\n设计背景\n-# 也可以直接回复本帖')
  assert.equal(inner[2]!.content, '**用哪个方案？**')
  const menu = inner[3]!.components![0]!
  assert.equal(menu.custom_id, `orca:sel:${id}:0`)
  assert.deepEqual(
    menu.options!.map((o) => [o.label, o.description, o.default === true]),
    [
      ['方案 A', '推荐 · 快速上线', true],
      ['方案 B', '更稳妥', false]
    ]
  )
  assert.equal(inner[4]!.content, '**什么时候发布？**')
  const submit = inner[9]!.components![0]!
  assert.deepEqual(
    [submit.label, submit.style, submit.custom_id],
    ['按推荐提交', ButtonStyle.Primary, `orca:rec:${id}`]
  )
  assert.ok(budget(body.components).count <= 40)
})

test('V2 select, submit, expand and collapse each stay V2 with a single round trip', async (t) => {
  const { account, ask, comments } = await harness(t, {
    context: '设计背景',
    questions: threeQuestions
  })
  const { message, id } = await ask()
  const select = click(`orca:sel:${id}:1`, message, true, ['0'])
  await account.click(select.body as never)
  assert.equal(select.deferred(), 0)
  const refreshed = select.updates[0]
  assertV2(refreshed)
  const inner = refreshed.components[1]!.components!
  assert.equal(inner[5]!.components![0]!.options![0]!.default, true)
  assert.equal(inner[9]!.components![0]!.label, '提交选择')
  assert.equal(inner[9]!.components![0]!.style, ButtonStyle.Primary)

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
    [10, 14, 10, 10, 10, 10, 1]
  )
  assert.equal(box.components![0]!.content, summary)
  assert.equal(box.components![2]!.content, '设计背景')
  assert.equal(box.components![3]!.content, '**1 · 用哪个方案？**\n**✓ 方案 A**（推荐）\n方案 B')
  assert.deepEqual(
    [box.components![6]!.components![0]!.label, box.components![6]!.components![0]!.custom_id],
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
    inner
      .slice(2)
      .map((node) => [
        node.type,
        node.components![0]!.content,
        node.accessory!.label,
        node.accessory!.style
      ]),
    [
      [CT.Section, '**方案 A**\n-# 快速上线', '选择', ButtonStyle.Primary],
      [CT.Section, '**方案 B**\n-# 更稳妥', '选择', ButtonStyle.Secondary]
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

test('cards over 40 components or 4000 characters fall back to classic before sending', async (t) => {
  const many = Array.from({ length: 20 }, (_, i) => ({ label: `选项 ${i + 1}` }))
  const wide = Array.from({ length: 10 }, (_, i) => ({
    label: `${i}${'长'.repeat(199)}`,
    detail: '说'.repeat(200)
  }))
  for (const options of [many, wide]) {
    const { sent, ask } = await harness(t, { questions: [{ prompt: '选哪个？', options }] })
    await ask()
    const body = sent[0] as Payload
    assert.equal(body.flags, undefined)
    assert.equal(typeof body.content, 'string')
  }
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
  assert.equal(body.content, `<@${OWNER}> 需要你拍板：请帮我拍板`)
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
  assert.equal(update.content, `<@${OWNER}> 需要你拍板：请帮我拍板`)
  assert.equal((update.embeds as unknown[]).length, 1)

  const classic = await harness(t, { style: 'classic', questions: threeQuestions })
  const card = await classic.ask()
  assert.equal(typeof (classic.sent[0] as Payload).content, 'string')
  const v2 = click(`orca:sel:${card.id}:0`, card.message, true, ['1'])
  await classic.account.click(v2.body as never)
  assertV2(v2.updates[0])
})

test('reading a V2 card back returns its text instead of an empty message', async () => {
  const card = doneV2(
    { prompt: '发版方式', answer: '推送时机 → 合并发版', origin: 'discord', summary: '' },
    'x'
  )
  const expected = `✅ **已确认**：发版方式\n> 推送时机 → 合并发版${DONE}`
  const Real = ContainerComponent as unknown as new (data: unknown) => unknown
  for (const components of [card.components, card.components.map((c) => new Real(c))]) {
    const parsed = await parseMessage({ id: '1', content: '', components })
    assert.equal(parsed.text, expected)
  }
})

test('editCard picks the V2 or classic body from the stored message flags', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cards-v2-edit-'))
  const state = new State(dir)
  const api = new Discord(
    { guildId: 'guild', forumId: 'forum', ownerIds: [OWNER] } as Config,
    state
  )
  t.after(async () => {
    await api.client.destroy()
    state.close()
    await rm(dir, { recursive: true, force: true })
  })
  Object.defineProperty(api.client, 'user', { value: { id: 'self' }, writable: true })
  const edits: unknown[] = []
  let flags = new MessageFlagsBitField(V2)
  api.client.channels.fetch = (async () => ({
    type: ChannelType.PublicThread,
    guildId: 'guild',
    viewable: true,
    isDMBased: () => false,
    isSendable: () => true,
    isVoiceBased: () => false,
    messages: {
      fetch: async () => ({
        author: { id: 'self' },
        flags,
        edit: async (b: unknown) => edits.push(b)
      })
    }
  })) as never
  const seen: boolean[] = []
  const build = (v2: boolean) => {
    seen.push(v2)
    return v2 ? { flags: V2, components: [] } : { content: 'x', embeds: [] }
  }
  await api.editCard(THREAD, 'm', build as never)
  flags = new MessageFlagsBitField(0)
  await api.editCard(THREAD, 'm', build as never)
  assert.deepEqual(seen, [true, false])
  assert.ok(!('content' in (edits[0] as object)))
  assert.equal((edits[1] as { content: string }).content, 'x')
})
