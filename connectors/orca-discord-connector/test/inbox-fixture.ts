import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { ChannelType } from 'discord.js'
import { Account } from '../src/account.ts'
import type { Config } from '../src/config.ts'
import { offlineRuntime, testHost, testOverrides } from './host.ts'
import type { Incoming } from '../src/inbox.ts'
import { record, text } from '../src/messages.ts'

export async function setup(
  t: TestContext,
  options: {
    minor?: number
    config?: Partial<Config>
    overrides?: ReturnType<typeof testOverrides>
  } = {}
) {
  const dir = await mkdtemp(join(tmpdir(), 'inbound-'))
  const deliveries: Record<string, unknown>[] = []
  const stored: { name: string; mimeType: string; bytes: string }[] = []
  const logs: string[] = []
  const host = testHost(t, {
    async call(method: string, data: Record<string, unknown>) {
      switch (method) {
        case 'channel.botItems.lanes':
          return { lanes: [{ id: 'w', slug: 'work', state: 'active' }] }
        case 'channel.seam.readMute':
          return { muted: false }
        case 'channel.seam.readLink':
          return { muted: false, linked: false }
        case 'channel.attachments.store': {
          const files = Array.isArray(data.files)
            ? data.files.map((value) => {
                const file = record(value)
                return {
                  name: text(file.name),
                  mimeType: text(file.mimeType),
                  bytes: text(file.bytes)
                }
              })
            : []
          stored.push(...files)
          return { paths: files.map((file) => `stored/${file.name}`) }
        }
        case 'channel.seam.start':
        case 'channel.botItems.add':
        case 'channel.botItems.comment':
          deliveries.push(data)
          return { outcome: 'started', itemUid: 'item' }
        case 'channel.seam.leaveLines':
          return { ok: true }
        default:
          throw new Error('Unexpected host operation')
      }
    }
  })
  const a = new Account(
    host,
    'bot',
    {
      guildId: 'guild',
      forumId: 'forum',
      defaultInboundLaneId: 'w',
      ownerIds: ['owner'],
      allowWrites: false,
      enabled: true,
      watchedChannelIds: [],
      watchedIncludeBots: true,
      streamProgress: 'status',
      defaultTopicAgent: '',
      defaultTopicModel: '',
      defaultTopicEffort: '',
      ...options.config
    },
    dir,
    'test',
    () => {},
    (line) => logs.push(line),
    options.overrides ?? testOverrides(),
    offlineRuntime(host, options.minor).coreSync
  )
  t.after(async () => {
    await a.close()
    await rm(dir, { recursive: true, force: true })
  })
  Object.defineProperty(a.api.client, 'user', { value: { id: 'self' }, writable: true })
  const reactions = new Set<string>()
  a.api.react = async (_channel, message, emoji, remove) => {
    if (remove) {
      reactions.delete(message)
      return
    }
    if (a.api.state.receipts().some((r) => r.message === message) && emoji === '👀') {
      reactions.add(message)
    }
  }
  const messages = {
    async fetch(): Promise<never> {
      throw new Error('No quote')
    }
  }
  const message = (patch: Partial<Incoming> = {}): Incoming => ({
    id: '123',
    channelId: 'dm',
    channel: { type: ChannelType.DM, messages, isThread: () => false },
    mentions: { users: new Set<string>() },
    content: '[work] hello',
    author: { id: 'owner', bot: false, displayName: 'Owner' },
    ...patch
  })
  return { a, message, deliveries, reactions, logs, stored }
}
