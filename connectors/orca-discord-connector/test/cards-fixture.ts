import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { Account } from '../src/account.ts'
import { cardId, groupFor } from '../src/buttons.ts'
import type { Config, Item } from '../src/config.ts'
import { syncTopic } from '../src/topics.ts'
import { testHost, testOverrides } from './host.ts'

const OWNER = '300000000000000000'
const THREAD = 'thread-1'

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
  cardStyle: 'classic',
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
export function interaction(options: InteractionOptions) {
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

export type Row = { toJSON(): { components: Record<string, unknown>[] } }
export type Embed = {
  title?: string
  description?: string
  color?: number
  author?: { name?: string }
  fields?: { name: string; value: string; inline?: boolean }[]
  footer?: { text?: string }
}

export async function harness(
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
    () => {},
    testOverrides()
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
export type MenuOption = { label: string; description?: string; default?: boolean; emoji?: unknown }
export const actionsOf = (row: Row | undefined) => (row?.toJSON().components ?? []) as Action[]
export const HEAD = `<@${OWNER}> 需要你拍板：`
export const DONE = '\n-# 在 Discord 选择 · 已同步回 Orca'
