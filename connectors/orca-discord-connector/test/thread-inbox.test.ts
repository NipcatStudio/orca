import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ChannelType } from 'discord.js'
import { sendReply } from '../src/actions.ts'
import { setup } from './inbox-fixture.ts'

test('warnings log a redacted diagnostic without leaking raw errors', async (t) => {
  const { a, logs } = await setup(t)
  a.warn('send', new Error('sensitive-token-value'))
  a.warn('send', new Error('sensitive-token-value'))
  assert.equal(logs.length, 1)
  assert.match(
    logs[0],
    /^\[discord-bot\] send: retryable .*Check the connection and permissions\.$/
  )
  assert.ok(!logs[0].includes('sensitive-token-value'))
})
test('ordinary replies clear the original receipt before turn end without adding a completion reaction', async (t) => {
  const { a, message, reactions } = await setup(t)
  await a.inbox.receive(message())
  const external = a.api.state.lookup('discord:msg:123')?.external
  a.api.send = async () => '500'
  assert.deepEqual([...reactions], ['123'])
  const marked: string[] = []
  const react = a.api.react
  a.api.react = async (channel, id, emoji, remove) => {
    marked.push(`${id}:${emoji}:${remove}`)
    await react(channel, id, emoji, remove)
  }
  const ok = await sendReply(a.inbox, {
    conversation: { externalId: external },
    text: 'done',
    replyId: 'answer-1'
  })
  assert.deepEqual(ok, { ok: true, status: 'posted', messageId: '500' })
  assert.deepEqual(marked, ['123:👀:true'])
  assert.equal(reactions.size, 0)
  await a.event({ kind: 'turn-ended', conversation: { externalId: external } })
  assert.equal(a.api.state.receipts().length, 0)
  assert.deepEqual(marked, ['123:👀:true'])
})
function subscribedThread(t: TestContext) {
  return setup(t).then(({ a, message, deliveries }) => {
    const external = `${a.inbox.account}:thread1`
    a.api.state.bind({ channel: 'thread1', external, thread: 1, message: 'root' })
    const thread = {
      guildId: 'guild',
      channelId: 'thread1',
      channel: {
        type: ChannelType.PublicThread,
        messages: message().channel.messages,
        isThread: () => true,
        parentId: 'other-forum',
        name: 'Topic'
      }
    }
    return { a, message, deliveries, external, thread }
  })
}
test('an unmentioned owner message continues in a subscribed thread', async (t) => {
  const { a, message, deliveries, external, thread } = await subscribedThread(t)
  await a.inbox.receive(message({ ...thread, id: '201', content: 'continue' }))
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].externalId, external)
  assert.equal(deliveries[0].prompt, 'continue')
})
test('watched parents never admit thread bots or webhooks, including legacy and subscribed routes', async (t) => {
  const { a, message, deliveries, external, thread } = await subscribedThread(t)
  a.api.config.watchedChannelIds = ['other-forum', 'thread2']
  a.api.config.watchedIncludeBots = true
  const { state } = a.api
  const legacy = `${a.inbox.account}:thread2:w`
  state.bind({ channel: 'thread2', external: legacy, thread: 1, message: '101' })
  state.set(`extnotice:${legacy}`, '1')
  state.accept('thread2', '101')
  const alerts = Array.from({ length: 60 }, (_, i) =>
    message({
      ...thread,
      channelId: `thread${(i % 6) + 1}`,
      id: String(i + 200),
      author: { id: 'ci', bot: true },
      webhookId: i % 2 ? 'hook' : null,
      mentions: { users: new Set(['self']) }
    })
  )
  for (const alert of alerts) {
    await a.inbox.receive(alert)
  }
  t.mock.method(a.api, 'channel', async () => ({
    ...thread.channel,
    messages: {
      async fetch() {
        return new Map(alerts.filter((m) => m.channelId === 'thread2').map((m) => [m.id, m]))
      }
    }
  }))
  await a.inbox.backfill()
  await a.inbox.receive(
    message({ ...thread, channelId: 'thread2', id: '301', content: 'unrelated' })
  )
  assert.equal(deliveries.length, 0)
  await a.inbox.receive(message({ ...thread, id: '302', content: 'continue' }))
  await a.inbox.receive(
    message({
      ...thread,
      channelId: 'thread2',
      id: '303',
      content: 'start',
      mentions: { users: new Set(['self']) }
    })
  )
  assert.deepEqual(
    deliveries.map((d) => [d.externalId, d.prompt]),
    [
      [external, 'continue'],
      [legacy, 'start']
    ]
  )
})
test('a subscribed thread message mentioning only someone else is ignored', async (t) => {
  const { a, message, deliveries, thread } = await subscribedThread(t)
  await a.inbox.receive(message({ ...thread, id: '202', content: '<@999999999999999999> hello' }))
  assert.equal(deliveries.length, 0)
})
test('a plain text channel still requires a mention even when a route exists', async (t) => {
  const { a, message, deliveries } = await setup(t)
  a.api.state.bind({
    channel: 'plain1',
    external: `${a.inbox.account}:plain1`,
    thread: 0,
    message: 'root'
  })
  await a.inbox.receive(
    message({
      id: '203',
      channelId: 'plain1',
      guildId: 'guild',
      channel: {
        type: ChannelType.GuildText,
        messages: message().channel.messages,
        isThread: () => false,
        name: 'general'
      },
      content: 'hello'
    })
  )
  assert.equal(deliveries.length, 0)
})
test('a muted subscribed thread is not auto-replied without a mention', async (t) => {
  const { a, message, deliveries, thread } = await subscribedThread(t)
  a.api.state.set('mute:thread1', '1')
  await a.inbox.receive(message({ ...thread, id: '204', content: 'muted' }))
  assert.equal(deliveries.length, 0)
})
test('a subscribed thread started with a lane keeps the original external on later replies', async (t) => {
  const { a, message, deliveries, thread } = await subscribedThread(t)
  const external = `${a.inbox.account}:thread1:w`
  a.api.state.bind({ channel: 'thread1', external, thread: 1, message: 'root-w' })
  await a.inbox.receive(message({ ...thread, id: '205', content: '#work hello' }))
  await a.inbox.receive(message({ ...thread, id: '206', content: 'later' }))
  assert.deepEqual(
    deliveries.map((d) => [d.externalId, d.prompt]),
    [
      [external, 'hello'],
      [external, 'later']
    ]
  )
})

test('legacy topic default fields never reach channel.seam.start', async (t) => {
  const { a, message, deliveries } = await setup(t, {
    config: {
      defaultInboundLaneId: '',
      defaultTopicAgent: 'pi',
      defaultTopicModel: 'deepseek/deepseek-flash',
      defaultTopicEffort: 'max'
    }
  })
  await a.inbox.receive(message({ content: 'hello' }))
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].agent, 'codex')
  assert.equal(deliveries[0].laneId, undefined)
  assert.deepEqual(
    ['agentOverride', 'model', 'effort'].filter((key) => key in deliveries[0]),
    []
  )
})
test('only this Bot’s managed role admits and strips a role mention', async (t) => {
  const { a, message, deliveries } = await setup(t)
  for (const [id, managed, botId] of [
    ['1', false, 'self'],
    ['2', true, 'other'],
    ['3', true, 'self']
  ] as const) {
    await a.inbox.receive(
      message({
        id,
        guildId: 'guild',
        channelId: 'plain',
        channel: {
          type: ChannelType.GuildText,
          messages: message().channel.messages,
          isThread: () => false
        },
        content: '<@&456> hello',
        mentions: { users: new Set(), roles: [{ id: '456', managed, tags: { botId } }] }
      })
    )
  }
  assert.deepEqual(
    deliveries.map((d) => [d.deliveryId, d.prompt]),
    [['discord:msg:3', 'hello']]
  )
})
