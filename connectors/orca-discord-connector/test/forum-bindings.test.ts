import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChannelType, Client, Events } from 'discord.js'
import { configOf, type Item } from '../src/config.ts'
import { sanitizeDraft } from '../src/draft.ts'
import {
  initialPrimary,
  primaryConfig,
  saveBindings,
  validateBindings,
  type Bot
} from '../src/bindings.ts'
import { record } from '../src/messages.ts'
import { groupFor, cardId } from '../src/buttons.ts'
import { testHost, offlineRuntime } from './host.ts'
import { item, OWNER, click, threeQuestions, assertV2 } from './cards-v2-fixture.ts'
import { handlers } from '../src/handlers.ts'

const first = '100000000000000000',
  second = '200000000000000000'
const legacy = {
  enabled: true,
  guildId: '400000000000000000',
  forumId: first,
  ownerIds: [OWNER],
  defaultInboundLaneId: 'front',
  cardStyle: 'v2'
}
const binding = { botId: 'b', forumChannelId: second }
const multi = { ...legacy, forumBindings: [binding] }
const routed = {
  ...legacy,
  outboundSync: { enabledHomeByBot: { b: true } },
  forumBindings: [{ ...binding, defaultInboundLaneId: 'design' }]
}
const bot = (id: string, config: Bot['config'] = null): Bot => ({
  id,
  name: id,
  paused: false,
  config
})
test('bindings keep legacy configs implicit and reject competing claims across accounts', () => {
  assert.equal(
    JSON.stringify(
      configOf({ ...multi, forumBindings: [{ ...binding, defaultInboundLaneId: '' }] })
    ),
    JSON.stringify(configOf(multi))
  )
  assert.deepEqual(sanitizeDraft(routed)?.forumBindings, routed.forumBindings)
  assert.throws(() =>
    configOf({ ...multi, forumBindings: [{ ...binding, defaultInboundLaneId: 'invalid lane' }] })
  )
  assert.deepEqual(configOf(legacy), configOf({ ...legacy, forumBindings: [] }))
  assert.deepEqual(
    sanitizeDraft({ ...legacy, forumBindings: [{ ...binding, secret: 'discard' }] })?.forumBindings,
    [binding]
  )
  for (const row of [
    { ...binding, botId: 'a' },
    { ...binding, forumChannelId: first },
    { ...binding, forumChannelId: '999999999999999999' },
    { ...binding, botId: 'c' }
  ]) {
    assert.throws(
      () => configOf({ ...multi, forumBindings: [binding, row] }, 'a'),
      /only be linked once/
    )
  }
  assert.throws(
    () =>
      validateBindings(
        [bot('a'), bot('b'), bot('c', { ...legacy, forumId: second })],
        'a',
        configOf(multi)
      ),
    /only be linked once/
  )
  assert.throws(
    () =>
      validateBindings([bot('a', multi), bot('b')], 'b', configOf({ ...legacy, forumId: second })),
    /only be linked once/
  )
})

test('a disabled independent connection can join the active primary without losing its settings', async (t) => {
  const saved = { ...legacy, forumId: second, enabled: false }
  const extra = bot('b', saved)
  const primary = bot('a', legacy)
  const bots = [extra, primary]
  const host = testHost(t, {
    async call(method, params) {
      if (method === 'channel.bots.list') {
        return { bots }
      }
      bots.find((b) => b.id === params.botId)!.config = configOf(
        params.config,
        String(params.botId)
      )
      return { ok: true }
    }
  })
  assert.equal(initialPrimary(bots, 'b'), 'a')
  assert.equal(initialPrimary(bots, ''), 'a')
  assert.equal(primaryConfig(extra)?.enabled, false)
  const config = configOf(multi, 'a')
  assert.deepEqual(validateBindings(bots, 'a', config), [extra])
  await saveBindings(host, 'a', config)
  assert.deepEqual(primary.config?.forumBindings, [binding])
  assert.deepEqual(extra.config, saved)
  assert.throws(
    () => configOf({ ...multi, forumBindings: [{ ...binding, botId: 'a' }] }, 'a'),
    /only be linked once/
  )
  extra.config = { ...legacy, forumId: '300000000000000000' }
  await assert.rejects(saveBindings(host, 'a', config), /only be linked once/)
  extra.config = { ...saved }
  delete extra.config.enabled
  assert.equal(primaryConfig(extra)?.enabled, false)
  assert.deepEqual(validateBindings(bots, 'a', config), [extra])
})

function forum(id: string) {
  const tags = [{ id: `${id}-original`, name: 'planned' }]
  const created: string[] = []
  return {
    id,
    guildId: legacy.guildId,
    type: ChannelType.GuildForum,
    viewable: true,
    guild: { members: { me: { permissionsIn: () => ({ has: () => true }) } } },
    availableTags: tags,
    created,
    async setAvailableTags(entries: typeof tags) {
      this.availableTags = entries.map((tag, i) => ({ ...tag, id: tag.id ?? `${id}-${i}` }))
      return this
    },
    threads: {
      async create(data: { appliedTags: string[] }) {
        created.push(...data.appliedTags)
        return { id: `thread-${id}` }
      }
    }
  }
}

test('one gateway preserves the primary topic, partitions cards, tags, replies and closure by Bot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'forums-'))
  const { HOME, USERPROFILE } = process.env
  process.env.HOME = process.env.USERPROFILE = dir
  const retired = bot('retired', { ...legacy, enabled: false })
  const bots = [
    bot('a', { ...legacy, outboundSync: { enabledHomeByBot: { a: true } } }),
    bot('b'),
    retired
  ]
  const items: Item[] = [
    { ...item, ownerBotId: 'a', uid: 'ua', status: 'working', questionEvent: null, lastEventId: 0 },
    { ...item, uid: 'ub' }
  ]
  const writes: Record<string, unknown>[] = []
  const host = testHost(t, {
    async call(method, p) {
      switch (method) {
        case 'channel.bots.list':
          return { bots }
        case 'channel.bots.updateConfig':
          bots.find((b) => b.id === p.botId)!.config = record(p.config).forumOnly
            ? { forumOnly: true, enabled: false }
            : configOf(p.config, String(p.botId))
          return { ok: true }
        case 'channel.botItems.list':
          return { items: items.filter((i) => i.ownerBotId === p.botId) }
        case 'channel.botItems.get':
          return { item: items.find((i) => i.uid === p.itemUid) }
        case 'channel.botItems.events':
          return {
            events: [
              {
                id: 1,
                kind: 'commented',
                actor: { kind: 'bot' },
                data: { text: 'pick', ask: { questions: threeQuestions } }
              }
            ]
          }
        case 'channel.botItems.lanes':
          return {
            lanes:
              p.botId === 'b'
                ? [
                    {
                      id: 'other',
                      slug: 'design',
                      state: 'active',
                      homeOf: { accountId: 'other' }
                    },
                    { id: 'old', state: 'archived' },
                    { id: 'design', state: 'active', homeOf: 'owner' },
                    { id: 'review', state: 'active', homeOf: 'owner' }
                  ]
                : [{ id: 'front', state: 'active' }]
          }
        case 'channel.botItems.add':
          writes.push(p)
          return { itemUid: `new-${String(p.requestId)}` }
        case 'channel.seam.start':
        case 'channel.botItems.comment':
          writes.push(p)
          return { outcome: 'started' }
        default:
          return { ok: true, muted: false, linked: false }
      }
    }
  })
  t.mock.method(Client.prototype, 'login', async () => 'offline')
  const runtime = offlineRuntime(host)
  t.after(async () => {
    await runtime.close()
    if (HOME === undefined) {
      delete process.env.HOME
    } else {
      process.env.HOME = HOME
    }
    if (USERPROFILE === undefined) {
      delete process.env.USERPROFILE
    } else {
      process.env.USERPROFILE = USERPROFILE
    }
    await rm(dir, { recursive: true, force: true })
  })
  const f1 = forum(first),
    f2 = forum(second)
  const ready = () => {
    const a = runtime.accounts.get('a')!
    const client = a.api.client
    Object.defineProperty(client, 'user', { value: { id: 'self' } })
    t.mock.method(client.channels, 'fetch', async (id: string) => (id === first ? f1 : f2))
    t.mock.method(client, 'isReady', () => true)
    return a
  }
  await runtime.refresh()
  assert.deepEqual([...runtime.accounts.keys()], ['a'])
  assert.equal(runtime.issues.size, 0)
  const old = ready()
  await runtime.refresh()
  assert.equal(runtime.accounts.get('a'), old)
  assert.deepEqual(retired.config, { ...legacy, enabled: false })
  await old.sync()
  assert.equal(old.api.state.topic('ua')?.thread, `thread-${first}`)
  assert.equal(bots[1].config, null)
  await runtime.settings('save', { botId: 'a', config: multi })
  assert.deepEqual(bots[1].config, { forumOnly: true, enabled: false })
  assert.equal(runtime.accounts.get('b')?.api.config.defaultInboundLaneId, '')
  await runtime.settings('save', { botId: 'a', config: legacy })
  const disabled = { ...legacy, enabled: false }
  bots[1].config = disabled
  await runtime.settings('save', { botId: 'a', config: routed })
  assert.deepEqual(bots[1].config, disabled)
  assert.throws(() => validateBindings(bots, 'b', configOf(legacy, 'b')), /only be linked once/)
  const a = ready(),
    b = runtime.accounts.get('b')!
  const client = a.api.client
  assert.equal(client, b.api.client)
  const reactions: string[] = []
  for (const account of [a, b]) {
    account.api.react = async (channel, _msg, emoji) => {
      if (emoji === '✅') {
        reactions.push(channel)
      }
    }
    account.api.send = async (channel, key) => {
      account.api.state.remember(key, 'card', channel)
      return 'card'
    }
  }
  await runtime.settings('sync', { botId: 'a' })
  await Promise.all([a.serial.tail, b.serial.tail])
  assert.deepEqual(f1.created, [`${first}-1`])
  assert.deepEqual(f2.created, [`${second}-2`])
  for (const f of [f1, f2]) {
    assert.equal(f.availableTags[0].id, `${f.id}-original`)
    assert.deepEqual(
      f.availableTags.map((v) => v.name),
      ['计划中', '进行中', '待你决定', '等待中', '已完成', '已取消']
    )
  }
  assert.equal(a.api.state.topic('ub'), undefined)
  assert.equal(b.api.state.topic('ua'), undefined)
  const thread = `thread-${second}`
  const msg = {
    content: 'hello',
    guildId: legacy.guildId,
    author: { id: OWNER, bot: false },
    mentions: { users: new Set(['self']) }
  }
  for (const [id, parentId] of [
    ['1', first],
    ['2', second],
    ['3', ''],
    ['4', '']
  ] as const) {
    const incoming = {
      ...msg,
      id,
      channelId: parentId ? `thread-${parentId}` : id,
      channel: {
        parentId,
        isThread: () => !!parentId,
        type: id === '4' ? ChannelType.DM : ChannelType.GuildText
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the gateway reads only these fields from a text-only Discord message.
    client.emit(Events.MessageCreate, incoming as never)
  }
  await Promise.all([a.serial.tail, b.serial.tail])
  assert.deepEqual(
    writes
      .sort((x, y) =>
        String(x.deliveryId ?? x.requestId).localeCompare(String(y.deliveryId ?? y.requestId))
      )
      .map((w) => [w.botId, w.itemUid ?? w.laneId]),
    [
      ['a', 'ua'],
      ['b', 'ub'],
      ['a', 'front'],
      ['a', 'front']
    ]
  )
  items[0] = { ...items[0], lastEventId: 1 }
  await a.sync(['ua'])
  assert.deepEqual(
    a.api.state
      .receipts()
      .map((r) => r.message)
      .sort(),
    ['3', '4']
  )
  assert.deepEqual(
    b.api.state.receipts().map((r) => r.message),
    ['2']
  )
  const key = cardId(groupFor(`${b.key}:${thread}`, { uid: 'ub', question: '1' }))
  async function interact(action: string, values?: string[], channelId = thread) {
    const result = click(`orca:${action}`, 'card', true, values)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the card fixture provides only the interaction fields and response methods used by the handler.
    await a.click({ ...result.body, channelId } as never)
    return result
  }
  await interact(`rec:${key}`, undefined, `thread-${first}`)
  assert.equal(writes.length, 4)
  assertV2((await interact(`sel:${key}:1`, ['0'])).updates[0])
  assertV2((await interact(`sub:${key}`)).edits[0])
  assertV2((await interact(`exp:${key}:1`)).updates[0])
  assert.deepEqual([writes[4]?.botId, writes[4]?.itemUid, writes[4]?.questionId], ['b', 'ub', 'e1'])
  const archives: string[] = []
  b.api.archive = async (channel) => {
    archives.push(channel)
  }
  b.api.update = async () => thread
  items[1] = { ...items[1], status: 'done', questionEvent: null }
  handlers(runtime).itemsChanged({}, [{ ownerBotId: 'b', uid: 'ub' }])
  await b.serial.tail
  assert.deepEqual(reactions, [thread])
  assert.deepEqual(archives, [thread])
  assert.deepEqual(b.api.state.receipts(), [])
  assert.equal(a.api.state.topic('ua')?.closed, 0)
  assert.equal(b.api.state.topic('ub')?.closed, 1)
  for (const [id, channelId, content] of [
    ['5', '5', 'hello'],
    ['6', '5', 'follow up'],
    ['7', '7', '#review hello']
  ]) {
    await b.inbox.receive({
      ...msg,
      id,
      channelId,
      content,
      channel: {
        type: ChannelType.PublicThread,
        parentId: second,
        name: 'Topic',
        isThread: () => true,
        messages: {
          async fetch(): Promise<never> {
            throw new Error('No quote')
          }
        }
      }
    })
  }
  assert.deepEqual(
    writes.slice(5).map((w) => [w.botId, w.itemUid, w.laneId, w.text]),
    [
      ['b', undefined, 'design', 'hello'],
      ['b', 'new-discord:msg:5', undefined, 'follow up'],
      ['b', undefined, 'review', 'hello']
    ]
  )
})
