import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ButtonStyle, MessageFlags } from 'discord.js'
import { Account } from '../src/account.ts'
import type { Config, Item } from '../src/config.ts'
import { State } from '../src/state.ts'
import { echo, finishTopic, overview, syncRoot, syncTopic } from '../src/topics.ts'
import { testHost } from './host.ts'

const item: Item = {
  uid: 'u',
  ownerBotId: 'b',
  number: 1,
  chatId: 'c',
  status: 'working',
  title: 'Example',
  description: null,
  source: { kind: 'chat', title: null },
  doneMeans: null,
  questionEvent: null,
  waitEvent: null,
  snoozedUntil: null,
  lastEventId: 0,
  lastActivityAt: 1,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null
}

async function store(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'topics-'))
  const db = new State(dir)
  t.after(async () => {
    if (db.db.isOpen) {
      db.close()
    }
    await rm(dir, { recursive: true, force: true })
  })
  return { db, dir }
}

function fakeApi(log: string[], options: { reactError?: unknown; removeError?: unknown } = {}) {
  return {
    async create() {
      log.push('create')
      return 'thread-1'
    },
    async update(thread: string, root: string, _card: unknown, status: string) {
      log.push(`update ${thread} ${root} ${status}`)
      return 'root-2'
    },
    async archive(thread: string) {
      log.push(`archive ${thread}`)
    },
    async send() {
      return 'message'
    },
    async edit() {},
    async react(thread: string, message: string, emoji: string, remove = false) {
      log.push(`react ${thread} ${message} ${emoji}${remove ? ' remove' : ''}`)
      if (remove && options.removeError) {
        throw options.removeError
      }
      if (!remove && options.reactError) {
        throw options.reactError
      }
    }
  }
}

test('done Item reacts on the root before archiving and marks the topic closed', async (t) => {
  const { db } = await store(t)
  const log: string[] = []
  const api = fakeApi(log)
  await syncRoot(db, api, item, 'account')
  const done = { ...item, status: 'done' as const }
  const topic = (await syncRoot(db, api, done, 'account'))!
  await finishTopic(db, api, done, topic)
  assert.deepEqual(log, [
    'create',
    'update thread-1 thread-1 done',
    'react thread-1 root-2 ✅',
    'archive thread-1'
  ])
  assert.equal(db.topic('u')?.closed, 1)
})

test('missing Add Reactions permission still archives a done Item and closes the topic', async (t) => {
  const { db } = await store(t)
  const log: string[] = []
  const api = fakeApi(log, { reactError: new Error('Missing Permissions') })
  await syncRoot(db, api, item, 'account')
  const done = { ...item, status: 'done' as const }
  const topic = (await syncRoot(db, api, done, 'account'))!
  await finishTopic(db, api, done, topic)
  assert.deepEqual(log, [
    'create',
    'update thread-1 thread-1 done',
    'react thread-1 root-2 ✅',
    'archive thread-1'
  ])
  assert.equal(db.topic('u')?.closed, 1)
})

test('canceled Item archives directly without a done reaction', async (t) => {
  const { db } = await store(t)
  const log: string[] = []
  const api = fakeApi(log)
  await syncRoot(db, api, item, 'account')
  const canceled = { ...item, status: 'canceled' as const }
  const topic = (await syncRoot(db, api, canceled, 'account'))!
  await finishTopic(db, api, canceled, topic)
  assert.deepEqual(log, ['create', 'update thread-1 thread-1 canceled', 'archive thread-1'])
  assert.equal(db.topic('u')?.closed, 1)
})

test('reopened Item unarchives, clears closed, and best-effort removes the done reaction', async (t) => {
  const { db } = await store(t)
  const log: string[] = []
  const api = fakeApi(log, { removeError: { status: 404 } })
  await syncRoot(db, api, item, 'account')
  const done = { ...item, status: 'done' as const }
  const topic = (await syncRoot(db, api, done, 'account'))!
  await finishTopic(db, api, done, topic)
  log.length = 0
  await syncRoot(db, api, item, 'account')
  assert.deepEqual(log, ['update thread-1 root-2 in_progress', 'react thread-1 root-2 ✅ remove'])
  assert.equal(db.topic('u')?.closed, 0)
})

test('overview builds a colored structured Embed with Chinese status badges, lane and wait fields', () => {
  const badges = {
    planned: ['⚪ 计划中', 0x71717a],
    working: ['🟡 进行中', 0xeab308],
    needs_you: ['🟠 待你决定', 0xf97316],
    waiting: ['⏳ 等待中', 0x71717a],
    done: ['✅ 已完成', 0x22c55e],
    canceled: ['🚫 已取消', 0x52525b]
  } as const
  for (const [status, [badge, color]] of Object.entries(badges)) {
    const { root } = overview({ ...item, status } as Item)
    assert.equal(root.color, color)
    assert.equal(root.fields?.[0]?.value, badge)
    assert.equal(root.footer.text, `Orca Item #1 · ${badge}`)
  }
  const waiting = {
    ...item,
    status: 'waiting' as const,
    laneId: 'lane-1',
    description: '# 背景\n\n\n正文',
    doneMeans: '# 验收\n全部通过',
    waitReason: '等待 CI'
  } as Item
  const { root } = overview(waiting, [{ id: 'lane-1', name: '交付专线' }])
  assert.equal(root.title, '#1 Example')
  assert.equal(root.name, '[交付专线] #1 Example')
  assert.equal(root.description, '**背景**\n\n正文')
  assert.deepEqual(root.fields, [
    { name: '状态', value: '⏳ 等待中', inline: true },
    { name: '所属专线', value: '交付专线', inline: true },
    { name: '当前等待', value: '等待 CI', inline: false },
    { name: '验收标准', value: '**验收**\n全部通过', inline: false }
  ])
})

test('overview builds a single-line preview with waitReason priority and digest coverage', () => {
  const waiting = {
    ...item,
    status: 'waiting' as const,
    description: '# 背景\n正文',
    doneMeans: '全部通过',
    waitReason: '等待 CI\n通过后发布'
  } as Item
  const { preview, digest } = overview(waiting, [{ id: 'lane-1', name: '交付专线' }])
  assert.equal(preview, '⏳ 等待中 · 等待 CI 通过后发布')
  assert.ok(!preview.includes('\n'))
  const other = overview({ ...waiting, waitReason: '等待评审' } as Item, [
    { id: 'lane-1', name: '交付专线' }
  ])
  assert.notEqual(other.digest, digest)
  assert.equal(
    overview({ ...waiting } as Item, [{ id: 'lane-1', name: '交付专线' }]).digest,
    digest
  )

  const doneMeans = overview({
    ...item,
    status: 'done' as const,
    doneMeans: '验收：全部测试通过。需要发布。'
  } as Item)
  assert.equal(doneMeans.preview, '✅ 已完成 · 验收：全部测试通过')

  const bare = overview({ ...item, status: 'working' } as Item)
  assert.equal(bare.preview, '🟡 进行中 · #1 Example')

  const long = overview({
    ...item,
    status: 'planned' as const,
    description: `@everyone ${'很长的说明'.repeat(60)}`
  } as Item)
  assert.equal(Array.from(long.preview).length, 140)
  assert.ok(long.preview.endsWith('…'))
  assert.ok(!long.preview.includes('@everyone'))
})

test('echo renders bot bodies without prefix and quotes owner replies', () => {
  const botEvent = {
    kind: 'commented',
    id: 1,
    actor: { kind: 'bot' },
    data: { text: '### 标题' },
    at: 1
  }
  assert.equal(echo(botEvent), '### 标题')
  assert.equal(
    echo({ ...botEvent, actor: { kind: 'owner' }, data: { text: '按方案 A' } }),
    '> 按方案 A\n-# 来自 Orca'
  )
  assert.equal(
    echo({ ...botEvent, actor: { kind: 'owner' }, data: { text: '第一行\n\n第二行' } }),
    '> 第一行\n>\n> 第二行\n-# 来自 Orca'
  )
})

function cardApi(db: State, log: { sends: unknown[]; edits: unknown[] }) {
  let counter = 0
  return {
    async create() {
      return 'thread-1'
    },
    async update(_thread: string, _root: string, _card: unknown, _status: string) {
      return 'root-1'
    },
    async archive() {},
    async react() {},
    async send(channel: string, key: string, body: unknown) {
      const id = `m${++counter}`
      db.remember(key, id, channel)
      log.sends.push(body)
      return id
    },
    async edit(channel: string, message: string, body: unknown) {
      log.edits.push({ channel, message, body })
    }
  }
}

test('topic sync adds SuppressEmbeds to ordinary comments and builds an orange recommended decision card', async (t) => {
  const { db } = await store(t)
  const log = { sends: [] as unknown[], edits: [] as unknown[] }
  const api = cardApi(db, log)
  const host = testHost(t, {
    async call(name) {
      if (name === 'channel.seam.readMute') {
        return { muted: false }
      }
      if (name === 'channel.botItems.events') {
        return {
          events: [
            {
              id: 1,
              kind: 'commented',
              actor: { kind: 'bot' },
              data: { text: '普通评论 https://github.com/x/y' }
            },
            {
              id: 2,
              kind: 'commented',
              actor: { kind: 'bot' },
              data: {
                text: '背景',
                ask: {
                  context: '# 背景\n请选择方案',
                  questions: [
                    {
                      prompt: '用哪个方案？',
                      recommended: 0,
                      options: [
                        { label: '方案 A', detail: '快速上线' },
                        { label: '方案 B', detail: '更稳妥' }
                      ]
                    }
                  ]
                }
              }
            }
          ]
        }
      }
      throw new Error(`Unexpected ${name}`)
    }
  })
  await syncTopic(db, api as never, host, 'account', ['owner'], {
    ...item,
    status: 'needs_you',
    questionEvent: 2,
    lastEventId: 2
  })
  const comment = log.sends[0] as { flags?: number; content?: string }
  assert.equal(comment.flags, MessageFlags.SuppressEmbeds)
  assert.ok(comment.content?.includes('https://github.com/x/y'))
  const ask = log.sends[1] as {
    content?: string
    embeds?: {
      color?: number
      title?: string
      author?: { name?: string }
      description?: string
      fields?: { name: string; value: string; inline?: boolean }[]
      footer?: { text?: string }
    }[]
    components?: { toJSON(): { components: { style: number; label: string }[] } }[]
  }
  assert.equal(ask.content, '<@owner> 🟠 待你决定')
  assert.equal(ask.embeds?.length, 1)
  assert.equal(ask.embeds?.[0]?.color, 0xf97316)
  assert.equal(ask.embeds?.[0]?.title, undefined)
  assert.deepEqual(ask.embeds?.[0]?.author, { name: '🟠 待你决定' })
  assert.equal(ask.embeds?.[0]?.description, '**背景**\n请选择方案')
  assert.deepEqual(ask.embeds?.[0]?.fields, [
    { name: '用哪个方案？', value: '直接点击下方按钮确认', inline: false }
  ])
  assert.deepEqual(ask.embeds?.[0]?.footer, { text: '点按钮确认，或直接回复' })
  const button = ask.components?.[0]?.toJSON().components[0]
  assert.equal(button?.style, ButtonStyle.Primary)
  assert.ok(button?.label.startsWith('⭐ 1. 方案 A'))
  const choice = db.db.prepare('SELECT id FROM buttons LIMIT 1').get() as { id: string } | undefined
  assert.equal(db.choice(choice!.id)?.prompt, '用哪个方案？')
})

test('Discord button click rewrites the decision card to a green confirmation with prompt and choice', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'topics-click-'))
  const config: Config = {
    guildId: '100000000000000000',
    forumId: '200000000000000000',
    ownerIds: ['300000000000000000'],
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
  const host = testHost(t, {
    async call(name) {
      if (name === 'channel.seam.readMute') {
        return { muted: false }
      }
      return { outcome: 'started' }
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
  account.api.state.button('orca:click', {
    channel: 'channel-1',
    external: 'account:channel-1',
    groupId: 'group-1',
    promptId: 'prompt-1',
    optionId: 'a',
    label: '方案 A',
    message: 'msg-1',
    prompt: '用哪个方案？'
  })
  const edits: Record<string, unknown>[] = []
  const interaction = {
    customId: 'orca:click',
    user: { id: '300000000000000000' },
    channelId: 'channel-1',
    message: { id: 'msg-1', author: { id: 'self' } },
    async deferUpdate() {},
    async editReply(body: Record<string, unknown>) {
      edits.push(body)
    },
    async reply() {},
    async followUp() {}
  }
  await account.click(interaction as never)
  const edit = edits[0] as {
    content?: string
    components?: unknown[]
    embeds?: {
      title?: string
      description?: string
      author?: { name?: string }
      color?: number
      footer?: { text?: string }
    }[]
  }
  assert.equal(edit.content, '')
  assert.equal(edit.embeds?.length, 1)
  assert.equal(edit.embeds?.[0]?.color, 0x22c55e)
  assert.equal(edit.embeds?.[0]?.author?.name, '✅ 已确认')
  assert.equal(edit.embeds?.[0]?.title, undefined)
  assert.equal(edit.embeds?.[0]?.description, '**用哪个方案？**\n**你的选择**：方案 A')
  assert.equal(edit.embeds?.[0]?.footer?.text, '已同步回 Orca · 来自 Discord')
  const expand = (edit.components as { toJSON(): { components: Record<string, unknown>[] } }[])[0]
  const expandButton = expand?.toJSON().components[0]
  assert.equal(expandButton?.label, '📄 展开原问题')
  assert.match(String(expandButton?.custom_id), /^orca:exp:[0-9a-f]+:1$/)
})

test('Orca answer sync rewrites the decision card to a green confirmation with reply summary', async (t) => {
  const { db } = await store(t)
  const log = { sends: [] as unknown[], edits: [] as unknown[] }
  const api = cardApi(db, log)
  let call = 0
  const host = testHost(t, {
    async call(name) {
      if (name === 'channel.seam.readMute') {
        return { muted: false }
      }
      if (name === 'channel.botItems.events') {
        call++
        if (call === 1) {
          return {
            events: [
              {
                id: 5,
                kind: 'commented',
                actor: { kind: 'bot' },
                data: {
                  text: 'Proceed?',
                  ask: {
                    questions: [
                      { prompt: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }
                    ]
                  }
                }
              }
            ]
          }
        }
        return {
          events: [
            {
              id: 6,
              kind: 'commented',
              actor: { kind: 'owner' },
              data: { text: '按方案 A 执行' }
            }
          ]
        }
      }
      throw new Error(`Unexpected ${name}`)
    }
  })
  const waiting = { ...item, status: 'needs_you' as const, questionEvent: 5, lastEventId: 5 }
  await syncTopic(db, api as never, host, 'account', ['owner'], waiting)
  await syncTopic(db, api as never, host, 'account', ['owner'], {
    ...item,
    status: 'working',
    questionEvent: null,
    lastEventId: 6
  })
  const edit = log.edits[0] as {
    channel: string
    body: {
      content?: string
      components?: unknown[]
      embeds?: {
        title?: string
        description?: string
        author?: { name?: string }
        color?: number
        footer?: { text?: string }
      }[]
    }
  }
  assert.equal(edit.channel, 'thread-1')
  assert.equal(edit.body.content, '')
  assert.equal(edit.body.embeds?.length, 1)
  assert.equal(edit.body.embeds?.[0]?.color, 0x22c55e)
  assert.equal(edit.body.embeds?.[0]?.author?.name, '✅ 已确认')
  assert.equal(edit.body.embeds?.[0]?.title, undefined)
  assert.equal(edit.body.embeds?.[0]?.description, '**Proceed?**\n**回复内容**：按方案 A 执行')
  assert.equal(edit.body.embeds?.[0]?.footer?.text, '双向已同步 · 来自 Orca')
  const expand = (
    edit.body.components as { toJSON(): { components: Record<string, unknown>[] } }[]
  )[0]
  const expandButton = expand?.toJSON().components[0]
  assert.equal(expandButton?.label, '📄 展开原问题')
  assert.match(String(expandButton?.custom_id), /^orca:exp:[0-9a-f]+:1$/)
})
