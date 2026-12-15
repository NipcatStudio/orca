import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ChannelType } from 'discord.js'
import { setup } from './inbox-fixture.ts'

const unknown = () => Object.assign(new Error('Unknown Channel'), { status: 404, code: 10003 })

test('backfill drops only obsolete channel cursors and keeps Item history and newer deliveries', async (t) => {
  const { a, logs } = await setup(t)
  const { state } = a.api
  state.save({ uid: 'u', thread: 'missing', root: '1', digest: 'd', cursor: 17, closed: 1 })
  state.accept('missing', '1')
  state.accept('cached', '2')
  state.accept('live', '3')
  state.accept('advanced', '4')
  t.mock.method(a.api, 'channel', async (id: string) => {
    if (id === 'missing') {
      throw unknown()
    }
    if (id === 'advanced') {
      state.accept(id, '5')
      throw unknown()
    }
    return {
      messages: {
        async fetch() {
          if (id === 'cached') {
            throw unknown()
          }
          return new Map()
        }
      }
    }
  })
  await a.inbox.backfill()
  assert.deepEqual(
    state.cursors().sort((a, b) => a.channel.localeCompare(b.channel)),
    [
      { channel: 'advanced', message: '5' },
      { channel: 'live', message: '3' }
    ]
  )
  assert.equal(state.topic('u')?.cursor, 17)
  assert.ok(state.received('1'))
  assert.deepEqual(logs, [])
  assert.equal(a.lastError, undefined)
})

test('permission, network and unrelated message failures keep their backfill cursor and warning', async (t) => {
  const { a, logs, message } = await setup(t)
  const { state } = a.api
  state.accept('denied', '1')
  state.accept('offline', '2')
  state.accept('message', '3')
  t.mock.method(a.api, 'channel', async (id: string) => {
    if (id === 'denied') {
      throw Object.assign(new Error('denied'), { status: 403, code: 50013 })
    }
    if (id === 'offline') {
      throw new Error('offline')
    }
    return {
      messages: {
        async fetch() {
          return new Map([['4', message({ id: '4' })]])
        }
      }
    }
  })
  t.mock.method(a.inbox, 'receive', async () => {
    throw unknown()
  })
  await a.inbox.backfill()
  assert.equal(state.cursors().length, 3)
  assert.equal(logs.length, 3)
  assert.match(logs.join('\n'), /403 50013/)
  assert.match(logs.join('\n'), /retryable/)
  assert.match(logs.join('\n'), /404 10003/)
})

test('a watched feed skips pre-watch history, resumes once and resets after deselection', async (t) => {
  const { a, message, deliveries, logs } = await setup(t, {
    config: { watchedChannelIds: ['100'] }
  })
  const channel = {
    type: ChannelType.GuildAnnouncement,
    isThread: () => false,
    messages: message().channel.messages
  }
  const notice = (id: string) =>
    message({
      id,
      channel,
      guildId: 'guild',
      channelId: '100',
      author: { id: 'ci', bot: true },
      webhookId: 'hook',
      content: `Build ${id}`
    })
  const feed = Array.from({ length: 50 }, (_, i) => notice(String(i + 101)))
  t.mock.method(a.api, 'channel', async () => ({
    ...channel,
    messages: {
      async fetch({ after, limit }: { after?: string; limit: number }) {
        const page = after ? feed.filter((m) => m.id > after).slice(0, limit) : feed.slice(-limit)
        return new Map(page.toReversed().map((m) => [m.id, m]))
      }
    }
  }))
  const { state, config } = a.api
  await a.inbox.backfill()
  assert.deepEqual(state.cursors(), [{ channel: '100', message: '150' }])
  assert.equal(state.received('150'), false)
  assert.equal(deliveries.length, 0)
  feed.push(notice('151'))
  await a.inbox.backfill()
  await a.inbox.receive(notice('151'))
  config.watchedChannelIds = []
  await a.inbox.backfill()
  feed.push(notice('152'))
  config.watchedChannelIds = ['100']
  await a.inbox.backfill()
  assert.equal(state.received('152'), false)
  assert.equal(state.cursors()[0].message, '152')
  await a.inbox.receive(notice('153'))
  assert.deepEqual(
    deliveries.map((d) => d.deliveryId),
    ['discord:msg:151', 'discord:msg:153']
  )
  assert.deepEqual(logs, [])
})

test('an empty watched text channel can recover its first direct bot post after a disconnect', async (t) => {
  const { a, message, deliveries } = await setup(t, { config: { watchedChannelIds: ['100'] } })
  const channel = {
    type: ChannelType.GuildText,
    isThread: () => false,
    messages: message().channel.messages
  }
  const post = message({
    id: '101',
    guildId: 'guild',
    channelId: '100',
    channel,
    author: { id: 'ci', bot: true },
    content: 'Build'
  })
  t.mock.method(a.api, 'channel', async () => ({
    ...channel,
    messages: {
      async fetch({ after }: { after?: string }) {
        return after === '100' ? new Map([[post.id, post]]) : new Map()
      }
    }
  }))
  await a.inbox.backfill()
  assert.equal(deliveries.length, 0)
  await a.inbox.backfill()
  assert.deepEqual(
    deliveries.map((d) => d.deliveryId),
    ['discord:msg:101']
  )
})
