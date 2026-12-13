import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChannelType } from 'discord.js'
import { act, sendReply } from '../src/actions.ts'
import { Account } from '../src/account.ts'
import { testHost } from './host.ts'
import type { Incoming } from '../src/inbox.ts'
import { canView } from '../src/discord.ts'
import { locate } from '../src/messages.ts'

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'inbound-'))
  const deliveries: Record<string, unknown>[] = []
  const host = testHost(t, {
    async call(method: string, data: Record<string, unknown>) {
      switch (method) {
        case 'channel.botItems.lanes':
          return { lanes: [{ id: 'w', slug: 'work', state: 'active' }] }
        case 'channel.seam.readMute':
          return { muted: false }
        case 'channel.seam.readLink':
          return { muted: false, linked: false }
        case 'channel.attachments.store':
          return { paths: ['stored/image.png'] }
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
      enabled: true
    },
    dir,
    'test',
    () => {}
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
  return { a, message, deliveries, reactions }
}
test('an accepted DM records thinking before reaction, dedupes and releases on turn end', async (t) => {
  const { a, message, deliveries, reactions } = await setup(t)
  const msg = message()
  await a.inbox.receive(msg)
  await a.inbox.receive(msg)
  assert.deepEqual([...reactions], ['123'])
  assert.deepEqual(
    deliveries.map((d) => [d.deliveryId, d.laneId, d.prompt]),
    [['discord:msg:123', 'w', 'hello']]
  )
  assert.equal(a.api.state.received('123'), true)
  const route = a.api.state.lookup('discord:msg:123')!
  a.api.state.bind({ ...route, message: 'bot-reply' })
  assert.equal(a.api.state.waking(route.external), 'discord:msg:123')
  await a.event({ kind: 'turn-ended', conversation: { externalId: deliveries[0].externalId } })
  assert.equal(reactions.size, 0)
  assert.equal(a.api.state.receipts().length, 0)
})
test('a forum starter adopts its thread, then routes unmentioned replies only until muted', async (t) => {
  const { a, message, deliveries } = await setup(t)
  const forum = {
    guildId: 'guild',
    channelId: '123',
    channel: {
      type: ChannelType.PublicThread,
      messages: message().channel.messages,
      isThread: () => true,
      parentId: 'forum',
      name: 'Question'
    }
  }
  await a.inbox.receive(message(forum))
  await a.inbox.receive(message({ ...forum, id: '124', content: 'next' }))
  a.api.state.set('mute:123', '1')
  await a.inbox.receive(message({ ...forum, id: '125', content: 'muted' }))
  assert.equal(a.api.state.bound('123')?.uid, 'item')
  assert.deepEqual(
    deliveries.map((d) => [d.itemUid ?? d.laneId, d.text, d.requestId]),
    [
      ['w', 'hello', 'discord:msg:123'],
      ['item', 'next', 'discord:msg:124']
    ]
  )
  await a.inbox.clear()
  assert.deepEqual(a.api.state.receipts(), [])
})
test('forward locators still resolve beyond the inline budget; stored images reach the Lane', async (t) => {
  const { a, message, deliveries } = await setup(t)
  const files = Array.from({ length: 6 }, (_, i) => ({
    id: String(i),
    name: 'image.png',
    url: 'https://cdn.discordapp.com/img',
    size: 9
  }))
  const msg = message({ messageSnapshots: [{ id: 'child', attachments: files }] })
  assert.equal(locate(msg, '5', 'child')?.parentId, '123')
  assert.equal(locate(msg, '5', 'unrelated'), null)
  a.inbox.files.request = async () => new Response(Buffer.from('89504e470d0a1a0a00', 'hex'))
  await a.inbox.receive(msg)
  assert.match(String(deliveries[0].prompt), /stored\/image.png/)
  assert.match(String(deliveries[0].prompt), /discord:msg:123\/child\/5/)
})
test('ViewChannel refusal is visible as degraded status, without leaking the gateway payload', async (t) => {
  const { a } = await setup(t)
  try {
    canView(false)
  } catch (e) {
    a.warn('forum', e)
  }
  assert.equal(a.summary().state, 'degraded')
  assert.match(a.summary().lastError!, /ViewChannel/)
})
test('owner actions cannot cross conversations, bypass write settings or redirect a reply', async (t) => {
  const { a, message } = await setup(t)
  await a.inbox.receive(message())
  const delivery = {
    verb: 'post',
    turnFor: 'owner',
    args: { text: 'hello' },
    ref: 'discord:msg:123'
  }
  await assert.rejects(act(a.inbox, delivery, {}), /enabled writes/)
  a.api.config.allowWrites = true
  await assert.rejects(
    act(a.inbox, { ...delivery, conversation: { externalId: 'another' } }, {}),
    /this conversation/
  )
  await assert.rejects(act(a.inbox, { ...delivery, turnFor: 'someone_else' }, {}), /owner/)
  const replies: (string | undefined)[] = []
  a.api.send = async (_, __, body) => {
    replies.push(body.reply?.messageReference?.toString())
    return String(500 + replies.length)
  }
  await act(a.inbox, delivery, {})
  await act(a.inbox, { ...delivery, ref: 'discord:msg:123/reply' }, {})
  await sendReply(a.inbox, {
    conversation: { externalId: a.api.state.lookup('discord:msg:123')?.external },
    text: 'reply',
    replyId: 'answer'
  })
  assert.deepEqual(replies, [undefined, '123', '123'])
})
