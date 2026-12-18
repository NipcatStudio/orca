import type { State } from '../src/state.ts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ButtonStyle, MessageFlags } from 'discord.js'
import { Account } from '../src/account.ts'
import type { Config } from '../src/config.ts'
import { syncTopic } from '../src/topics.ts'
import { testHost, testOverrides } from './host.ts'
import { item, store } from './topics-fixture.ts'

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
    flags?: number
    components?: {
      type: number
      content?: string
      accent_color?: number
      components?: {
        type: number
        content?: string
        components?: { type: number; content?: string }[]
        accessory?: { style: number; label: string }
      }[]
    }[]
  }
  assert.equal(log.sends.length, 2)
  assert.equal(ask.flags, MessageFlags.IsComponentsV2)
  assert.equal(ask.components?.[0]?.content, '<@owner> 需要你拍板')
  const container = ask.components?.[1]
  assert.equal(container?.accent_color, 0xf97316)
  assert.equal(
    container?.components?.[0]?.content,
    '### 用哪个方案？\n### 背景\n请选择方案\n-# 也可以直接回复本帖'
  )
  assert.equal(
    container?.components?.[2]?.components?.[0]?.content,
    '**A.** 方案 A — 快速上线 · `★推荐`'
  )
  assert.equal(container?.components?.[2]?.accessory?.style, ButtonStyle.Primary)
  assert.equal(container?.components?.[2]?.accessory?.label, '选 A')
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
    () => {},
    testOverrides()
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
  assert.deepEqual(edit.components, [])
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
  assert.deepEqual(edit.body.components, [])
})
