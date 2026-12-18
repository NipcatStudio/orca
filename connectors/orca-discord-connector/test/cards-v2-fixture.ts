import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { MessageFlags, MessageFlagsBitField } from 'discord.js'
import { Account } from '../src/account.ts'
import { cardId, groupFor } from '../src/buttons.ts'
import type { Config, Item } from '../src/config.ts'
import { syncTopic } from '../src/topics.ts'
import { testHost, testOverrides } from './host.ts'

export const OWNER = '300000000000000000'
export const THREAD = 'thread-1'
export const V2 = MessageFlags.IsComponentsV2
export const DONE = '\n-# 在 Discord 选择 · 已同步回 Orca'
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
export type Payload = { flags?: number; components: Node[]; content?: unknown; embeds?: unknown }

export const item: Item = {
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
export const threeQuestions = [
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
export function assertV2(payload: unknown): asserts payload is Payload {
  const body = payload as Payload
  assert.equal(body.flags, V2)
  assert.ok(!('content' in body) && !('embeds' in body), 'V2 payload leaked content/embeds')
}

export function click(customId: string, messageId: string, v2: boolean, values?: string[]) {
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

export async function harness(
  t: TestContext,
  input: {
    questions: unknown[]
    text?: string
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
            text: input.text ?? '请帮我拍板',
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
    (line) => logs.push(line),
    testOverrides()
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
