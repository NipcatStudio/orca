import assert from 'node:assert/strict'
import { test } from 'node:test'
import { configOf, type Item } from '../src/config.ts'
import { handlers } from '../src/handlers.ts'
import { record } from '../src/messages.ts'
import { offlineRuntime, testHost } from './host.ts'
import { setup } from './inbox-fixture.ts'
import { item } from './runtime-fixture.ts'

const config = configOf(
  {
    guildId: '100000000000000000',
    forumId: '200000000000000000',
    ownerIds: ['300000000000000000'],
    forumBindings: [{ botId: 'other', forumChannelId: '400000000000000000' }],
    outboundSync: { enabledLanesByBot: { bot: ['work'] } }
  },
  'bot'
)

test('full reconciliation skips new Home and unlisted lanes, keeps old threads and paginates', async (t) => {
  const { a } = await setup(t, { config })
  const items: Item[] = Array.from({ length: 52 }, (_, i) => ({
    ...item,
    uid: `item${i}`,
    number: i + 1,
    ownerBotId: 'bot',
    laneId: i % 2 ? 'other' : null
  }))
  a.host = testHost(t, {
    async call(method, p) {
      if (method === 'channel.botItems.list') {
        const offset = Number(record(p.cursor).number ?? 0)
        return { items: items.slice(offset, offset + 50) }
      }
      return { muted: false }
    }
  })
  t.mock.method(a.api.client, 'isReady', () => true)
  const writes: string[] = []
  a.api.create = async (root) => {
    writes.push(root.name)
    return 'new'
  }
  a.api.update = async (thread) => {
    writes.push(thread)
    return 'old-root'
  }
  await a.sync()
  assert.deepEqual(writes, [])
  assert.equal(a.lastError, undefined)
  items[51].laneId = 'work'
  a.api.state.save({
    uid: 'item0',
    thread: 'old',
    root: 'old-root',
    digest: '',
    cursor: 0,
    closed: 0,
    forumId: config.forumId
  })
  await a.sync()
  assert.deepEqual(writes, ['old', '#52 Example'])
  assert.equal(a.api.state.topic('item51')?.thread, 'new')
})

test('panel overrides await creation, preserve paused history through closure and resume once', async (t) => {
  const current: Item = { ...item, ownerBotId: 'bot' }
  const other = { ...item, ownerBotId: 'other', uid: 'v', laneId: 'work' }
  const bots = [
    { id: 'bot', name: 'First', config, paused: false },
    { id: 'other', name: 'Second', config: { forumOnly: true }, paused: false }
  ]
  const host = testHost(t, {
    async call(method, p) {
      switch (method) {
        case 'channel.bots.list':
          return { bots }
        case 'channel.botItems.list':
          return { items: [p.botId === 'bot' ? current : other] }
        case 'channel.botItems.lanes':
          if (p.botId === 'bot') {
            throw new Error('offline')
          }
          return { lanes: [{ id: 'work', name: 'Work', state: 'active' }] }
        case 'channel.botItems.get':
          return { item: p.itemUid === 'u' ? current : other }
        case 'channel.botItems.events':
          return {
            events: [{ id: 1, kind: 'commented', actor: { kind: 'bot' }, data: { text: 'reply' } }]
          }
        default:
          return { muted: false }
      }
    }
  })
  const runtime = offlineRuntime(host)
  const panel = new Map<string, (p: unknown) => Promise<unknown>>()
  Object.assign(runtime.orca, {
    panels: {
      handle(name: string, fn: (p: unknown) => Promise<unknown>) {
        panel.set(name, fn)
        return { dispose() {} }
      }
    },
    channels: {
      handle() {
        return { dispose() {} }
      }
    }
  })
  t.mock.method(runtime, 'refresh', async () => {})
  await runtime.start()
  const { a } = await setup(t, { config, overrides: runtime.overrides })
  a.host = host
  runtime.accounts.set('bot', a)
  t.mock.method(a.api.client, 'isReady', () => true)
  const writes: string[] = []
  a.api.create = async () => {
    writes.push('create')
    return 'thread'
  }
  a.api.archive = async () => {
    writes.push('archive')
  }
  a.api.update = async () => {
    writes.push('update')
    return 'thread'
  }
  a.api.send = async () => {
    writes.push('reply')
    return 'msg'
  }
  const request = (name: string, p = {}) => panel.get(`discord.${name}`)!({ botId: 'bot', ...p })
  const set = (mode: string) => request('setItemSync', { itemUid: 'u', mode })
  await request('list')
  assert.deepEqual(await request('listItems'), {
    errors: [],
    items: [
      {
        botId: 'bot',
        botName: 'First',
        itemUid: 'u',
        title: 'Example',
        number: 1,
        laneName: '',
        hasExistingTopic: false,
        override: 'inherit',
        enabled: false,
        reason: 'default_off'
      },
      {
        botId: 'other',
        botName: 'Second',
        itemUid: 'v',
        title: 'Example',
        number: 1,
        laneName: 'Work',
        hasExistingTopic: false,
        override: 'inherit',
        enabled: false,
        reason: 'default_off'
      }
    ]
  })
  await assert.rejects(set('invalid'), /Invalid Item/)
  await assert.rejects(request('setItemSync', { itemUid: 'v', mode: 'on' }), /Item unavailable/)
  await assert.rejects(
    request('setItemSync', { primaryId: 'other', itemUid: 'u', mode: 'on' }),
    /Connect/
  )
  assert.equal((await runtime.overrides.read('bot')).size, 0)
  assert.deepEqual(await set('on'), {
    enabled: true,
    override: 'on',
    hasExistingTopic: true,
    reason: 'override_on'
  })
  assert.deepEqual(writes, ['create'])
  const before = a.api.state.topic('u')
  const cursors = a.api.state.cursors()
  assert.deepEqual(await set('off'), {
    enabled: false,
    override: 'off',
    hasExistingTopic: true,
    reason: 'override_off'
  })
  current.status = 'done'
  current.lastEventId = 1
  handlers(runtime).itemsChanged({}, [current])
  await a.serial.tail
  await a.sync()
  assert.deepEqual(a.api.state.topic('u'), before)
  assert.deepEqual(a.api.state.cursors(), cursors)
  assert.deepEqual(writes, ['create'])
  current.status = 'working'
  assert.deepEqual(await set('inherit'), {
    enabled: true,
    override: 'inherit',
    hasExistingTopic: true,
    reason: 'existing_topic'
  })
  await a.sync()
  assert.equal(a.api.state.topic('u')?.cursor, 1)
  assert.deepEqual(writes, ['create', 'reply'])
  current.title = 'Changed'
  a.api.update = async () => {
    throw new Error('private transport details')
  }
  const failed = record(await set('on'))
  assert.equal(failed.override, 'on')
  assert.match(String(failed.error), /Check the connection/)
  assert.doesNotMatch(String(failed.error), /private transport/)
  runtime.accounts.clear()
  await runtime.close()
})

test('API 1.13 reconciles lane changes, native overrides and panel writes without losing a topic', async (t) => {
  let enabled = false
  let current: Item = { ...item, ownerBotId: 'bot', laneId: 'review', externalSync: 'inherit' }
  const bots = [
    { id: 'bot', name: 'First', config: { ...config, forumBindings: [] }, paused: false }
  ]
  const host = testHost(t, {
    async call(method, p) {
      switch (method) {
        case 'channel.bots.list':
          return { bots }
        case 'channel.botItems.list':
          return { items: [current] }
        case 'channel.botItems.lanes':
          return { lanes: [{ id: 'review', state: 'active', externalSyncDefault: enabled }] }
        case 'channel.botItems.get':
          return { item: current }
        case 'channel.botItems.setExternalSync':
          if (
            p.itemUid !== current.uid ||
            (p.externalSync !== 'on' && p.externalSync !== 'off' && p.externalSync !== 'inherit')
          ) {
            throw new Error('Invalid write')
          }
          current = { ...current, externalSync: p.externalSync }
          return { item: current }
        default:
          return { muted: false }
      }
    }
  })
  const runtime = offlineRuntime(host, 13)
  await runtime.settings('list', {})
  const { a } = await setup(t, { config, overrides: runtime.overrides, minor: 13 })
  runtime.accounts.set('bot', a)
  a.host = host
  t.mock.method(a.api.client, 'isReady', () => true)
  t.mock.method(runtime, 'schedule', () => {})
  a.api.create = async () => 'thread'
  a.api.update = async () => 'root'
  const events = handlers(runtime)
  const set = (mode: string) =>
    runtime.settings('setItemSync', { botId: 'bot', itemUid: 'u', mode })
  await a.sync()
  assert.equal(a.api.state.topic('u'), undefined)
  enabled = true
  events.botsChanged()
  await a.serial.tail
  const topic = a.api.state.topic('u')
  assert.equal(topic?.thread, 'thread')
  current = { ...current, status: 'done', externalSync: 'off' }
  events.itemsChanged({}, [{ ownerBotId: 'bot', uid: 'u' }])
  await a.serial.tail
  assert.deepEqual(a.api.state.topic('u'), topic)
  assert.equal(a.lastError, undefined)
  current = { ...current, status: 'working', title: 'Changed' }
  await runtime.overrides.set('bot', 'u', 'off')
  assert.deepEqual(await set('on'), {
    enabled: true,
    reason: 'override_on',
    override: 'on',
    hasExistingTopic: true
  })
  assert.equal(current.externalSync, 'on')
  assert.equal((await runtime.overrides.read('bot')).size, 0)
  assert.notEqual(a.api.state.topic('u')?.digest, topic?.digest)
  await set('off')
  assert.equal(current.externalSync, 'off')
  await runtime.overrides.set('bot', 'u', 'off')
  assert.equal(record(await set('inherit')).reason, 'existing_topic')
  assert.equal(current.externalSync, 'inherit')
  assert.equal((await runtime.overrides.read('bot')).size, 0)
  enabled = false
  events.botsChanged()
  await a.serial.tail
  current = { ...current, uid: 'new' }
  events.itemsChanged({}, [current])
  await a.serial.tail
  assert.equal(a.api.state.topic('new'), undefined)
  current.externalSync = 'on'
  a.api.create = async () => 'new-thread'
  events.itemsChanged({}, [current])
  await a.serial.tail
  assert.equal(a.api.state.topic('new')?.thread, 'new-thread')
})
