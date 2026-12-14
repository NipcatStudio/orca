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

test('overview renders a plain-text root: no status prefix, scrubbed IDs, lane trailer and a 2000 char cap', () => {
  const waiting = {
    ...item,
    status: 'waiting' as const,
    laneId: 'lane-1',
    description:
      '# 背景\n\n\n承接主人经 `msg_976008c99ce0` 转交的优化 @everyone\n参见 ctx_abcdef123456 的记录，see ctx_abcdef123456 for more',
    doneMeans: '## 验收\n全部通过',
    waitReason: '等待 CI\n通过后发布'
  } as Item
  const lanes = [{ id: 'lane-1', name: '交付专线' }]
  const { root, digest } = overview(waiting, lanes)
  assert.equal(root.name, '#1 Example')
  assert.equal(
    root.content,
    '等待：等待 CI 通过后发布\n\n### 背景\n\n承接主人转交的优化 @\u200beveryone\n参见的记录，see for more\n\n**验收标准**\n### 验收\n全部通过\n-# 交付专线 · Item #1'
  )
  assert.notEqual(overview({ ...waiting, waitReason: '等待评审' } as Item, lanes).digest, digest)
  assert.equal(overview({ ...item } as Item).root.content, 'Example\n-# Item #1')

  const long = overview({
    ...item,
    description: `${'很长的说明。'.repeat(400)}`,
    doneMeans: '验收'.repeat(400)
  } as Item).root.content
  assert.ok(Array.from(long).length <= 2000)
  assert.match(long, /…（完整说明见 Orca）\n\n\*\*验收标准\*\*/)
  assert.ok(long.endsWith('\n-# Item #1'))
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
    },
    async editCard(channel: string, message: string, build: (v2: boolean) => unknown) {
      log.edits.push({ channel, message, body: build(false) })
    }
  }
}

test('topic sync silences ordinary comments and builds a compact decision card with detail lines', async (t) => {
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
  assert.equal(comment.flags, MessageFlags.SuppressEmbeds | MessageFlags.SuppressNotifications)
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
  assert.equal(ask.content, '<@owner> 需要你拍板：用哪个方案？')
  assert.equal(log.sends.length, 2)
  assert.deepEqual(ask.embeds, [
    {
      color: 0xf97316,
      description: '### 背景\n请选择方案\n\n**方案 A** — 快速上线\n**方案 B** — 更稳妥',
      footer: { text: '也可以直接回复本帖' }
    }
  ])
  const button = ask.components?.[0]?.toJSON().components[0]
  assert.equal(button?.style, ButtonStyle.Primary)
  assert.equal(button?.label, '方案 A')
  const choice = db.db.prepare('SELECT id FROM buttons LIMIT 1').get() as { id: string } | undefined
  assert.equal(db.choice(choice!.id)?.prompt, '用哪个方案？')
})

test('Discord button click collapses the decision card to a plain confirmation line', async (t) => {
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
  assert.equal(
    edit.content,
    '✅ **已确认**：用哪个方案？\n> 方案 A\n-# 在 Discord 选择 · 已同步回 Orca'
  )
  assert.deepEqual(edit.embeds, [])
  const expand = (edit.components as { toJSON(): { components: Record<string, unknown>[] } }[])[0]
  const expandButton = expand?.toJSON().components[0]
  assert.equal(expandButton?.label, '原问题')
  assert.equal(expandButton?.style, ButtonStyle.Secondary)
  assert.match(String(expandButton?.custom_id), /^orca:exp:[0-9a-f]+:1$/)
})

test('Orca answer sync points the decision card at the echoed reply instead of repeating it', async (t) => {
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
  assert.equal(edit.body.content, '✅ **已确认**：Proceed?\n-# 在 Orca 确认 · 回复见上条')
  assert.deepEqual(edit.body.embeds, [])
  const expand = (
    edit.body.components as { toJSON(): { components: Record<string, unknown>[] } }[]
  )[0]
  const expandButton = expand?.toJSON().components[0]
  assert.equal(expandButton?.label, '原问题')
  assert.match(String(expandButton?.custom_id), /^orca:exp:[0-9a-f]+:1$/)
})
