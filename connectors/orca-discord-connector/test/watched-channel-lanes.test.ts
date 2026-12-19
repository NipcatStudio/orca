import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ChannelType, Client } from 'discord.js'
import { Account } from '../src/account.ts'
import { sendReply } from '../src/actions.ts'
import { configOf, routing, watchedChannelLaneOf, type Config } from '../src/config.ts'
import { sanitizeDraft } from '../src/draft.ts'
import type { Incoming } from '../src/inbox.ts'
import { record } from '../src/messages.ts'
import { offlineRuntime, testHost, testOverrides } from './host.ts'

const GUILD = '100000000000000000'
const FORUM = '200000000000000000'
const OWNER = '300000000000000000'
const CH_BUILD = '400000000000000001'
const CH_NEWS = '400000000000000002'
const CH_GENERAL = '400000000000000003'
const THREAD_BUILD = '400000000000000099'

async function setupLanes(
  t: TestContext,
  options: {
    config?: Partial<Config>
    lanes?: Record<string, unknown>[]
  } = {}
) {
  const dir = await mkdtemp(join(tmpdir(), 'watched-lanes-'))
  const deliveries: Record<string, unknown>[] = []
  const linked = new Set<string>()
  const logs: string[] = []
  const lanes = options.lanes ?? [
    {
      id: 'lane-concierge',
      slug: 'concierge',
      name: 'Concierge',
      state: 'active',
      defaults: { agent: 'codex' }
    },
    {
      id: 'lane-ci-alerts',
      slug: 'ci-alerts',
      name: 'CI Alerts',
      state: 'active',
      defaults: { agent: 'claude' }
    },
    {
      id: 'lane-archived',
      slug: 'old-alerts',
      name: 'Old Alerts',
      state: 'archived'
    }
  ]
  const host = testHost(t, {
    async call(method: string, data: Record<string, unknown>) {
      switch (method) {
        case 'channel.botItems.lanes':
          return { lanes }
        case 'channel.seam.readMute':
          return { muted: false }
        case 'channel.seam.readLink':
          return { muted: false, linked: linked.has(String(data.externalId)) }
        case 'channel.seam.start':
          linked.add(String(data.externalId))
          deliveries.push({ method, ...data })
          return { outcome: 'started' }
        case 'channel.seam.send':
          deliveries.push({ method, ...data })
          return { outcome: 'sent' }
        case 'channel.seam.leaveLines':
          return { ok: true }
        default:
          throw new Error(`Unexpected host call: ${method}`)
      }
    }
  })
  const a = new Account(
    host,
    'bot-primary',
    {
      guildId: GUILD,
      forumId: FORUM,
      defaultInboundLaneId: 'lane-concierge',
      ownerIds: [OWNER],
      allowWrites: false,
      enabled: true,
      watchedChannelIds: [CH_BUILD, CH_NEWS],
      watchedChannelLanes: { [CH_BUILD]: 'lane-ci-alerts' },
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
    testOverrides(),
    true
  )
  t.after(async () => {
    await a.close()
    await rm(dir, { recursive: true, force: true })
  })
  Object.defineProperty(a.api.client, 'user', { value: { id: 'self' }, writable: true })
  const reactions = new Set<string>()
  a.api.react = async (_channel, message, _emoji, remove) => {
    if (remove) {
      reactions.delete(message)
    } else {
      reactions.add(message)
    }
  }
  const messages = {
    async fetch(): Promise<never> {
      throw new Error('No quote')
    }
  }
  const message = (patch: Partial<Incoming> = {}): Incoming => ({
    id: '100',
    guildId: GUILD,
    channelId: CH_BUILD,
    channel: {
      type: ChannelType.GuildText,
      name: 'build-alerts',
      messages,
      isThread: () => false
    },
    mentions: { users: new Set<string>() },
    content: 'hello',
    author: { id: OWNER, bot: false, displayName: 'Owner' },
    ...patch
  })
  return { a, message, deliveries, reactions, logs, messages }
}

test('watchedChannelLanes keeps legacy config revisions stable, sorts keys, prunes unwatched channels and rejects invalid input', () => {
  const base = {
    guildId: GUILD,
    forumId: FORUM,
    ownerIds: [OWNER],
    defaultInboundLaneId: 'lane-concierge',
    watchedChannelIds: [CH_BUILD, CH_NEWS]
  }
  const baseline = JSON.stringify(configOf(base))
  assert.equal(configOf(base).watchedChannelLanes, undefined)
  assert.equal(
    JSON.stringify(configOf({ ...base, watchedChannelLanes: {} })),
    baseline,
    'empty watchedChannelLanes must not change revision'
  )
  assert.equal(
    JSON.stringify(configOf({ ...base, watchedChannelLanes: { [CH_BUILD]: '   ' } })),
    baseline,
    'blank channel overrides must omit watchedChannelLanes'
  )
  assert.equal(
    JSON.stringify(configOf({ ...base, watchedChannelLanes: { [CH_GENERAL]: 'lane-ci-alerts' } })),
    baseline,
    'unwatched channels must be pruned from watchedChannelLanes'
  )
  assert.equal(
    JSON.stringify(
      configOf({
        ...base,
        watchedChannelLanes: { [CH_NEWS]: 'concierge', [CH_BUILD]: 'ci-alerts' }
      })
    ),
    JSON.stringify(
      configOf({
        ...base,
        watchedChannelLanes: { [CH_BUILD]: 'ci-alerts', [CH_NEWS]: 'concierge' }
      })
    ),
    'channel override key order must be deterministic'
  )
  assert.throws(() =>
    configOf({ ...base, watchedChannelLanes: { 'not-a-snowflake': 'lane-ci-alerts' } })
  )
  assert.throws(() => configOf({ ...base, watchedChannelLanes: { [CH_BUILD]: 'bad lane!' } }))
  assert.throws(() => configOf({ ...base, watchedChannelLanes: { [CH_BUILD]: 42 } }))
  assert.throws(() => configOf({ ...base, watchedChannelLanes: ['lane-ci-alerts'] }))

  assert.equal(
    watchedChannelLaneOf(
      { watchedChannelIds: [CH_NEWS], watchedChannelLanes: { [CH_BUILD]: 'lane-ci-alerts' } },
      CH_BUILD
    ),
    '',
    'runtime lookup ignores entries for channels not in watchedChannelIds'
  )
})

test('watched channel override routes webhooks, owner posts and child threads to its target Lane while sibling watched channels and @mentions keep default Lane', async (t) => {
  const { a, message, deliveries, reactions, messages } = await setupLanes(t)
  const sent: { channel: string; reply?: string }[] = []
  a.api.send = async (channel, _key, body) => {
    sent.push({ channel, reply: body.reply?.messageReference?.toString() })
    return `sent-${sent.length}`
  }

  // 1. Webhook in watched channel with override (even with bracket prefix attempting to hijack)
  await a.inbox.receive(
    message({
      id: '201',
      channelId: CH_BUILD,
      webhookId: 'hook-ci',
      author: { id: 'hook-ci', bot: true, displayName: 'CI Hook' },
      content: '[concierge] Build failed on Win64'
    })
  )
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].laneId, 'lane-ci-alerts')
  assert.equal(deliveries[0].agent, 'claude')
  assert.match(String(deliveries[0].externalId), new RegExp(`:${CH_BUILD}:lane-ci-alerts$`))
  assert.equal(reactions.size, 0)

  // Reply to webhook routes back to CH_BUILD referencing message 201
  const reply = await sendReply(a.inbox, {
    conversation: { externalId: deliveries[0].externalId },
    text: 'Initial triage complete',
    replyId: 'r-1'
  })
  assert.equal(reply.status, 'posted')
  assert.deepEqual(sent, [{ channel: CH_BUILD, reply: '201' }])

  // 2. Owner message in watched channel with override -> routes to lane-ci-alerts
  await a.inbox.receive(
    message({
      id: '202',
      channelId: CH_BUILD,
      content: 'rerun packaging check'
    })
  )
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[1].method, 'channel.seam.send')
  assert.equal(deliveries[1].externalId, deliveries[0].externalId)

  // 3. Thread under watched channel with override:
  //    - Bot/webhook in thread stays strictly blocked
  //    - Owner @mention starts thread conversation in lane-ci-alerts
  //    - Follow-up owner reply stays on that thread's lane-ci-alerts externalId
  const buildThread = {
    type: ChannelType.PublicThread,
    name: 'Packaging failure thread',
    parentId: CH_BUILD,
    messages,
    isThread: () => true
  }
  await a.inbox.receive(
    message({
      id: '203',
      channelId: THREAD_BUILD,
      channel: buildThread,
      webhookId: 'hook-ci',
      author: { id: 'hook-ci', bot: true, displayName: 'CI Hook' },
      content: 'thread webhook noise',
      mentions: { users: new Set(['self']) }
    })
  )
  assert.equal(deliveries.length, 2)

  await a.inbox.receive(
    message({
      id: '204',
      channelId: THREAD_BUILD,
      channel: buildThread,
      content: '<@self> inspect this thread log',
      mentions: { users: new Set(['self']) }
    })
  )
  assert.equal(deliveries.length, 3)
  assert.equal(deliveries[2].laneId, 'lane-ci-alerts')
  assert.match(String(deliveries[2].externalId), new RegExp(`:${THREAD_BUILD}:lane-ci-alerts$`))

  await a.inbox.receive(
    message({
      id: '205',
      channelId: THREAD_BUILD,
      channel: buildThread,
      content: 'follow up without mention'
    })
  )
  assert.equal(deliveries.length, 4)
  assert.equal(deliveries[3].method, 'channel.seam.send')
  assert.equal(deliveries[3].externalId, deliveries[2].externalId)

  // 4. Sibling watched channel WITHOUT override -> inherits defaultInboundLaneId (lane-concierge)
  await a.inbox.receive(
    message({
      id: '206',
      channelId: CH_NEWS,
      channel: {
        type: ChannelType.GuildAnnouncement,
        name: 'release-news',
        messages,
        isThread: () => false
      },
      webhookId: 'hook-news',
      author: { id: 'hook-news', bot: true, displayName: 'News Hook' },
      content: 'Release published'
    })
  )
  assert.equal(deliveries.length, 5)
  assert.equal(deliveries[4].laneId, 'lane-concierge')
  assert.equal(deliveries[4].agent, 'codex')
  assert.match(String(deliveries[4].externalId), new RegExp(`:${CH_NEWS}:lane-concierge$`))

  // 5. Non-watched channel @mention -> stays on defaultInboundLaneId (lane-concierge)
  await a.inbox.receive(
    message({
      id: '207',
      channelId: CH_GENERAL,
      channel: {
        type: ChannelType.GuildText,
        name: 'general',
        messages,
        isThread: () => false
      },
      content: '<@self> quick question',
      mentions: { users: new Set(['self']) }
    })
  )
  assert.equal(deliveries.length, 6)
  assert.equal(deliveries[5].laneId, 'lane-concierge')
  assert.match(String(deliveries[5].externalId), new RegExp(`:${CH_GENERAL}:lane-concierge$`))
})

test('archived or missing watched-channel target Lane falls back safely to default Lane or Bot home chat', async (t) => {
  const { a, message, deliveries, logs } = await setupLanes(t, {
    config: {
      watchedChannelIds: [CH_BUILD],
      watchedChannelLanes: { [CH_BUILD]: 'lane-archived' },
      defaultInboundLaneId: 'lane-concierge'
    }
  })

  await a.inbox.receive(
    message({
      id: '301',
      channelId: CH_BUILD,
      webhookId: 'hook-ci',
      author: { id: 'hook-ci', bot: true, displayName: 'CI Hook' },
      content: 'Packaging failed'
    })
  )
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0].laneId, 'lane-concierge')
  assert.match(
    logs.join('\n'),
    /Watched channel Lane unavailable; routed to default inbound Lane\./
  )

  // When both channel target and default Lane are unavailable, fall back to Bot home chat
  const homeFallback = routing(
    'build alert',
    [{ id: 'lane-archived', slug: 'old', state: 'archived' }],
    'lane-also-gone',
    'lane-archived'
  )
  assert.deepEqual(homeFallback, {
    body: 'build alert',
    laneId: undefined,
    agent: 'codex',
    fallbackFrom: 'lane-archived'
  })

  // Explicit owner prefix still validates strictly
  assert.throws(() =>
    routing(
      '#old hello',
      [{ id: 'lane-archived', slug: 'old', state: 'archived' }],
      'lane-concierge',
      'lane-ci-alerts'
    )
  )
})

test('draft sanitization and settings save/list round-trip watchedChannelLanes without leaking to secondary forum accounts', async (t) => {
  const draft = sanitizeDraft({
    guildId: GUILD,
    forumId: FORUM,
    ownerIds: [OWNER],
    watchedChannelIds: [CH_BUILD, CH_NEWS],
    watchedChannelLanes: {
      [CH_NEWS]: '  ',
      [CH_BUILD]: 'ci-alerts',
      [CH_GENERAL]: 'lane-ci-alerts',
      'bad-id': 'lane-ci-alerts'
    }
  })
  assert.deepEqual(draft?.watchedChannelLanes, { [CH_BUILD]: 'ci-alerts' })
  assert.equal(
    sanitizeDraft({
      guildId: GUILD,
      forumId: FORUM,
      ownerIds: [OWNER],
      watchedChannelIds: [CH_BUILD]
    })?.watchedChannelLanes,
    undefined
  )

  const dir = await mkdtemp(join(tmpdir(), 'settings-watched-'))
  const { HOME, USERPROFILE } = process.env
  process.env.HOME = process.env.USERPROFILE = dir
  const bots: {
    id: string
    name: string
    paused: boolean
    config: Record<string, unknown> | null
  }[] = [
    { id: 'bot-a', name: 'Primary', paused: false, config: null },
    { id: 'bot-b', name: 'Secondary', paused: false, config: null }
  ]
  const host = testHost(t, {
    async call(method, p) {
      if (method === 'channel.bots.list') {
        return { bots }
      }
      if (method === 'channel.bots.updateConfig') {
        bots.find((b) => b.id === p.botId)!.config = record(p.config).forumOnly
          ? { forumOnly: true, enabled: false }
          : configOf(p.config, String(p.botId))
        return { ok: true }
      }
      if (method === 'channel.botItems.lanes') {
        return {
          lanes: [
            { id: 'lane-concierge', slug: 'concierge', name: 'Concierge', state: 'active' },
            { id: 'lane-ci-alerts', slug: 'ci-alerts', name: 'CI Alerts', state: 'active' }
          ]
        }
      }
      return { ok: true }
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

  await runtime.settings('save', {
    botId: 'bot-a',
    config: {
      guildId: GUILD,
      forumId: FORUM,
      ownerIds: [OWNER],
      defaultInboundLaneId: 'lane-concierge',
      enabled: true,
      watchedChannelIds: [CH_BUILD, CH_NEWS],
      watchedChannelLanes: { [CH_BUILD]: 'lane-ci-alerts' },
      watchedIncludeBots: true,
      forumBindings: [{ botId: 'bot-b', forumChannelId: '200000000000000009' }]
    }
  })
  const listed = (await runtime.settings('list', { botId: 'bot-a' })) as {
    id: string
    config: Config | null
  }[]
  assert.deepEqual(listed.find((b) => b.id === 'bot-a')?.config?.watchedChannelLanes, {
    [CH_BUILD]: 'lane-ci-alerts'
  })
  assert.equal(runtime.accounts.get('bot-b')?.api.config.watchedChannelLanes, undefined)
  assert.deepEqual(runtime.accounts.get('bot-b')?.api.config.watchedChannelIds, [])
})
