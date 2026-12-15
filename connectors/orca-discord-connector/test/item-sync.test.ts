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

test('API 1.12 panel deletes only on explicit off and replays history once on a new thread', async (t) => {
  const current: Item = { ...item, ownerBotId: 'bot', lastEventId: 1 }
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
  let created = 0
  a.api.create = async () => {
    return `thread-${++created}`
  }
  a.api.update = async () => {
    writes.push('update')
    return 'thread'
  }
  t.mock.method(a.api, 'channel', async (id: string) => ({
    isThread: () => true,
    parentId: config.forumId,
    async delete(reason: string) {
      writes.push(`${id}: ${reason}`)
    },
    async send({ content }: { content: string }) {
      writes.push(`${id}: ${content}`)
      return { id: `msg-${created}` }
    }
  }))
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
  assert.deepEqual(await set('inherit'), {
    enabled: true,
    override: 'inherit',
    hasExistingTopic: true,
    reason: 'existing_topic'
  })
  assert.deepEqual(writes, ['thread-1: reply'])
  const { state, progress } = a.api
  const external = `${a.key}:thread-1`
  await a.event({ kind: 'activity', conversation: { externalId: external }, text: 'Working' })
  assert.equal(progress?.live.has(external), true)
  state.setProgress({ external, turn: 1, channel: 'thread-1', message: 'progress', at: 1 })
  state.set('mute:thread-1', '1')
  assert.deepEqual(await set('off'), {
    enabled: false,
    override: 'off',
    hasExistingTopic: false,
    reason: 'override_off'
  })
  assert.equal(state.topic('u'), undefined)
  assert.equal(state.route(external), undefined)
  assert.equal(state.get('mute:thread-1'), undefined)
  assert.equal(state.getProgress(external), undefined)
  assert.equal(progress?.live.has(external), false)
  assert.equal(progress?.timers.size, 0)
  assert.deepEqual(state.cursors(), [])
  await set('off')
  await set('on')
  await a.sync()
  assert.equal(state.topic('u')?.cursor, 1)
  assert.equal(state.topic('u')?.thread, 'thread-2')
  assert.deepEqual(writes, [
    'thread-1: reply',
    'thread-1: Item external sync turned off in Orca',
    'thread-2: reply'
  ])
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

test('API 1.13 applies native off immediately and retries failed panel deletion during reconciliation', async (t) => {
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
  let created = 0
  a.api.create = async () => `thread-${++created}`
  const deleted: string[] = []
  let denied = false
  t.mock.method(a.api, 'thread', async (id: string) => ({
    async delete() {
      if (denied) {
        throw Object.assign(new Error('denied'), { status: 403, code: 50013 })
      }
      deleted.push(id)
    }
  }))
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
  assert.equal(topic?.thread, 'thread-1')
  current = { ...current, status: 'done', externalSync: 'off' }
  events.itemsChanged({}, [{ ownerBotId: 'bot', uid: 'u' }])
  await a.serial.tail
  assert.equal(a.api.state.topic('u'), undefined)
  assert.deepEqual(deleted, ['thread-1'])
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
  denied = true
  const failure = record(await set('off'))
  assert.equal(failure.hasExistingTopic, true)
  assert.match(String(failure.error), /delete topic.*will retry.*403 50013/)
  assert.equal(current.externalSync, 'off')
  const external = `${a.key}:thread-2`
  await a.event({ kind: 'activity', conversation: { externalId: external }, text: 'Working' })
  assert.equal(a.api.progress?.live.has(external), false)
  denied = false
  await a.sync()
  assert.equal(a.api.state.topic('u'), undefined)
  assert.deepEqual(deleted, ['thread-1', 'thread-2'])
  assert.equal(a.lastError, undefined)
  await set('on')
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
