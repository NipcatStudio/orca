import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buttons, decide } from '../src/buttons.ts'
import { State } from '../src/state.ts'
import { admit, configOf, diagnostic, Limiter, routing, Serial, type Item } from '../src/config.ts'
import { testHost } from './host.ts'
import { canView, gateway } from '../src/discord.ts'
import { Account, reconnectNeeded } from '../src/account.ts'
import { sanitizeDraft } from '../src/draft.ts'
import { Runtime } from '../src/main.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { echo, finishTopic, syncRoot, syncTopic } from '../src/topics.ts'
import { GatewayIntentBits, Partials } from 'discord.js'

const item: Item = {
  uid: 'u',
  ownerBotId: 'b',
  number: 1,
  chatId: 'c',
  status: 'working',
  title: 'Example',
  description: null,
  source: { kind: 'chat', title: null },
  doneMeans: null,
  questionEvent: null,
  waitEvent: null,
  snoozedUntil: null,
  lastEventId: 0,
  lastActivityAt: 1,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null
}
async function store(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'topics-'))
  const db = new State(dir)
  t.after(async () => {
    if (db.db.isOpen) {
      db.close()
    }
    await rm(dir, { recursive: true, force: true })
  })
  return { db, dir }
}
test('one item, one stable root across concurrent refresh, content edits, close and reopen', async (t) => {
  const { db } = await store(t)
  const changes: string[] = []
  const api = {
    async create(_root: unknown, tag: string) {
      changes.push(`create ${tag}`)
      return 'thread'
    },
    async update(thread: string, root: string, _card: unknown, tag: string) {
      changes.push(`${thread} ${root} ${tag}`)
      return root
    },
    async archive(thread: string) {
      changes.push(`archive ${thread}`)
    },
    async react() {},
    async edit() {},
    async send() {
      throw new Error('Unavailable')
    }
  }
  const serial = new Serial()
  const sync = (row: Item) =>
    serial.run(async () => {
      const topic = await syncRoot(db, api, row, 'account')
      if (topic) {
        await finishTopic(db, api, row, topic)
      }
    })
  await Promise.all([sync(item), sync(item), sync({ ...item, updatedAt: 2 })])
  assert.deepEqual(changes, ['create in_progress'])
  await sync({ ...item, title: 'Changed' })
  await sync({ ...item, status: 'done' })
  await sync({ ...item, status: 'done' })
  await sync(item)
  assert.deepEqual(changes, [
    'create in_progress',
    'thread thread in_progress',
    'thread thread done',
    'archive thread',
    'thread thread in_progress'
  ])
  assert.equal(db.topics().length, 1)
})
test('WAL state persists reply and message dedupe, cursor, thinking receipt and routing', async (t) => {
  const { dir, db } = await store(t)
  const route = { message: '123', external: 'account:thread', channel: 'thread', thread: 1 }
  db.bind(route)
  db.watch(route)
  db.accept('thread', '123')
  db.accept('thread', '98')
  db.remember('post', '1', 'thread')
  db.remember('post', '2', 'thread')
  db.close()
  const next = new State(dir)
  try {
    assert.equal(next.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
    assert.equal(next.sent('post'), '1')
    assert.equal(next.received('123'), true)
    assert.equal(next.lookup('discord:msg:123')?.external, route.external)
    assert.equal(next.receipts()[0].message, '123')
    assert.equal(next.cursors()[0].message, '123')
    next.clear('123')
    assert.equal(next.receipts().length, 0)
  } finally {
    next.close()
  }
})
test('competing prompt buttons share a durable group lock across worker restarts', async (t) => {
  const { dir, db } = await store(t)
  const groupId = 'p'
  const opts = [
    { label: 'Allow', id: 'a' },
    { label: 'Deny', id: 'd' }
  ]
  const { entries, rows } = buttons(groupId, opts)
  assert.equal(rows[0].toJSON().components.length, 2)
  assert.equal(entries[0].id, buttons(groupId, opts).entries[0].id)
  const choice = {
    message: '1',
    channel: 'c',
    external: 'e',
    groupId,
    promptId: 'p',
    optionId: 'a',
    label: 'Allow'
  }
  db.button(entries[0].id, choice)
  const host = testHost(t, {
    async call() {
      return { outcome: 'started' }
    }
  })
  const answers = await Promise.all(
    entries.map((x) => decide(db, host, 'b', x.id, { ...choice, optionId: x.choice.id }, '1'))
  )
  assert.deepEqual(answers, [true, false])
  db.close()
  const next = new State(dir)
  try {
    assert.deepEqual(next.choice(entries[0].id), choice)
    assert.equal(await decide(next, host, 'b', 'other', choice, '1'), false)
  } finally {
    next.close()
  }
})
test('an expired Item decision cannot become a new answer; a failed call releases the lock', async (t) => {
  const { db } = await store(t)
  const choice = {
    message: '1',
    channel: 'c',
    external: 'e',
    groupId: 'g',
    uid: 'u',
    question: '3',
    label: 'Go'
  }
  const host = testHost(t, {
    async call() {
      return { item }
    }
  })
  await assert.rejects(decide(db, host, 'b', 'one', choice, '1'), /no longer open/)
  assert.equal(db.decided('g'), false)
  const active = testHost(t, {
    async call() {
      return { item: { ...item, status: 'needs_you', questionEvent: 3 } }
    }
  })
  assert.equal(await decide(db, active, 'b', 'two', choice, '1'), true)
  assert.equal(await decide(db, active, 'b', 'one', choice, '1'), false)
})
test('Lane id, bracket and hash routes target active Lanes only and preserve Markdown links', () => {
  const lanes = [
    { slug: 'work', id: 'w', name: 'Work', state: 'active' },
    { slug: 'old', state: 'archived' }
  ]
  assert.equal(routing('hi', lanes, 'w').laneId, 'w')
  assert.equal(routing('[Work] hello', lanes, '').body, 'hello')
  assert.equal(routing('#work hello', lanes, '').laneId, 'w')
  assert.equal(routing('[work](https://x)', lanes, '').laneId, undefined)
  assert.throws(() => routing('#old hello', lanes, ''))
})
test('echo marker suppresses inbound comments, not an Orca owner reply', () => {
  const event = {
    kind: 'commented',
    id: 1,
    actor: { kind: 'owner' },
    data: { text: 'hello' },
    at: 1
  }
  assert.equal(echo(event), '> hello\n-# 来自 Orca')
  assert.equal(
    echo({ ...event, actor: { kind: 'bot' }, data: { text: '### 标题\n- 列表' } }),
    '### 标题\n- 列表'
  )
  assert.equal(echo({ ...event, data: { text: 'hello', requestId: 'discord:msg:123' } }), null)
})
test('Gateway has all intents plus DM partials and rejects bots, webhooks and non-owners', async () => {
  const client = gateway()
  assert.ok(
    client.options.intents.has([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ])
  )
  assert.ok(client.options.partials?.includes(Partials.Channel))
  await client.destroy()
  const user = { id: 'owner', bot: false }
  assert.ok(admit(user, null, 'self', ['owner']))
  assert.ok(!admit(user, null, 'self', []))
  assert.ok(!admit(user, 'hook', 'self', ['owner']))
  assert.ok(!admit({ ...user, bot: true }, null, 'self', ['owner']))
  assert.ok(!admit(user, null, 'owner', ['owner']))
  const rate = new Limiter()
  for (let i = 0; i < 30; i++) {
    rate.take(i)
  }
  assert.throws(() => rate.take(300))
  rate.take(61000)
})
test('public configuration omits credentials; diagnostics redact transport errors and classify failures', () => {
  const config = configOf({
    guildId: '100000000000000000',
    forumId: '200000000000000000',
    ownerIds: ['300000000000000000'],
    token: 'sensitive'
  })
  assert.ok(!JSON.stringify(config).includes('sensitive'))
  assert.throws(() => configOf({ ...config, defaultInboundLaneId: 'wrong.field.value' }))
  assert.ok(!diagnostic('send', new Error('sensitive')).error.includes('sensitive'))
  assert.equal(diagnostic('send', { status: 429 }).permanent, false)
  assert.equal(diagnostic('send', { status: 403 }).permanent, true)
  assert.throws(() => canView(false), /ViewChannel/)
})
test('adopted topic retains its bot-owned overview and settles a late question once', async (t) => {
  const { db } = await store(t)
  db.save({ uid: 'u', thread: 'thread', root: '', digest: '', cursor: 5, closed: 0 })
  const roots: string[] = []
  const settled: string[] = []
  const api = {
    async create(): Promise<string> {
      throw new Error('duplicate topic')
    },
    async update(_thread: string, root: string) {
      roots.push(root)
      return 'overview'
    },
    async send(channel: string, key: string) {
      db.remember(key, 'question', channel)
      return 'question'
    },
    async edit(_channel: string, message: string) {
      settled.push(message)
    },
    async editCard(_channel: string, message: string) {
      settled.push(message)
    },
    async archive() {},
    async react() {}
  }
  const host = testHost(t, {
    async call(name: string) {
      if (name === 'channel.seam.readMute') {
        return { muted: false }
      }
      return {
        events: [
          {
            id: 5,
            kind: 'commented',
            actor: { kind: 'bot' },
            data: {
              text: 'Proceed?',
              ask: { questions: [{ options: [{ label: 'Yes' }, { label: 'No' }] }] }
            }
          }
        ]
      }
    }
  })
  const sync = (value: Item) => syncTopic(db, api, host, 'a', ['owner'], value)
  const waiting = { ...item, lastEventId: 5, status: 'needs_you' as const, questionEvent: 5 }
  await sync(waiting)
  await sync(waiting)
  assert.equal(db.topic('u')?.root, 'overview')
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM buttons').get()?.n, 2)
  await sync({ ...item, lastEventId: 5 })
  await sync({ ...item, lastEventId: 5 })
  assert.deepEqual(roots, ['', 'overview'])
  assert.deepEqual(settled, ['question'])
})

test('topic defaults validate in config and survive draft sanitization', () => {
  const base = {
    guildId: '100000000000000000',
    forumId: '200000000000000000',
    ownerIds: ['300000000000000000']
  }
  const config = configOf({
    ...base,
    defaultTopicAgent: 'pi',
    defaultTopicModel: 'deepseek/deepseek-flash',
    defaultTopicEffort: 'MAX'
  })
  assert.deepEqual(
    [config.defaultTopicAgent, config.defaultTopicModel, config.defaultTopicEffort],
    ['pi', 'deepseek/deepseek-flash', 'max']
  )
  assert.throws(() => configOf({ ...base, defaultTopicAgent: 'not-an-agent' }))
  assert.throws(() => configOf({ ...base, defaultTopicModel: 'bad model name' }))
  assert.throws(() => configOf({ ...base, defaultTopicEffort: 'ludicrous' }))
  assert.equal(configOf(base).cardStyle, undefined, 'classic must not change existing revisions')
  assert.equal(configOf({ ...base, cardStyle: 'v2' }).cardStyle, 'v2')
  assert.equal(configOf({ ...base, cardStyle: 'fancy' }).cardStyle, undefined)
  assert.equal(sanitizeDraft({ ...base, cardStyle: 'v2' })?.cardStyle, 'v2')
  const invalid = sanitizeDraft({
    ...base,
    defaultTopicAgent: 'bad',
    defaultTopicModel: 'x'.repeat(129),
    defaultTopicEffort: 'HIGH',
    streamProgress: 'thinking'
  })
  assert.deepEqual(
    [invalid?.defaultTopicAgent, invalid?.defaultTopicModel, invalid?.defaultTopicEffort],
    ['', '', 'high']
  )
  const saved = sanitizeDraft({
    ...base,
    defaultTopicAgent: 'pi',
    defaultTopicModel: 'gpt-6.3-astra',
    defaultTopicEffort: 'high'
  })
  assert.deepEqual(
    [saved?.defaultTopicAgent, saved?.defaultTopicModel, saved?.defaultTopicEffort],
    ['pi', 'gpt-6.3-astra', 'high']
  )
  assert.deepEqual(
    [saved?.guildId, sanitizeDraft({})?.defaultTopicAgent],
    ['100000000000000000', '']
  )
})

test('refresh sends progress to channel.seam.watch only on host API 1.13+ and follows streamProgress changes', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'runtime-'))
  const home = process.env.USERPROFILE
  const unixHome = process.env.HOME
  process.env.USERPROFILE = base
  process.env.HOME = base
  t.after(async () => {
    if (home === undefined) {
      delete process.env.USERPROFILE
    } else {
      process.env.USERPROFILE = home
    }
    if (unixHome === undefined) {
      delete process.env.HOME
    } else {
      process.env.HOME = unixHome
    }
    await rm(base, { recursive: true, force: true })
  })
  t.mock.method(Account.prototype, 'login', () => {})
  const make = (minor: number, progress: () => string) => {
    const watches: Record<string, unknown>[] = []
    const orca = {
      api: { major: 1, minor },
      host: {
        has: () => true,
        async call(name: string, params: Record<string, unknown>) {
          if (name === 'channel.bots.list') {
            return {
              bots: [
                {
                  id: 'bot',
                  name: 'Bot',
                  paused: false,
                  config: {
                    guildId: '100000000000000000',
                    forumId: '200000000000000000',
                    ownerIds: ['300000000000000000'],
                    defaultInboundLaneId: '',
                    enabled: true,
                    streamProgress: progress()
                  }
                }
              ]
            }
          }
          if (name === 'channel.seam.watch') {
            watches.push(params)
          }
          return { ok: true, botIds: [] }
        }
      },
      storage: {
        async get() {
          return '11111111-2222-4333-8444-555555555555'
        },
        async set() {},
        async delete() {}
      },
      secrets: {
        async get() {
          return 'discord-token'
        }
      },
      log() {}
    } as unknown as OrcaWorkerApi
    return { runtime: new Runtime(orca), watches }
  }
  let mode = 'thinking'
  const modern = make(13, () => mode)
  await modern.runtime.refresh()
  mode = 'status'
  await modern.runtime.refresh()
  mode = 'off'
  await modern.runtime.refresh()
  await modern.runtime.close()
  assert.deepEqual(modern.watches, [
    { source: 'discord-bot', progress: 'thinking' },
    { source: 'discord-bot', progress: 'status' },
    { source: 'discord-bot' }
  ])
  const legacy = make(12, () => 'thinking')
  await legacy.runtime.refresh()
  await legacy.runtime.close()
  assert.deepEqual(legacy.watches, [{ source: 'discord-bot' }])
})

test('same revision reconnects when previous account is degraded and not ready', () => {
  type Previous = Parameters<typeof reconnectNeeded>[0]
  const ready = {
    revision: 'r',
    stopped: false,
    lastError: undefined as string | undefined,
    api: { client: { isReady: () => true } }
  }
  const check = (previous: unknown) => reconnectNeeded(previous as Previous, 'r')
  assert.equal(check(undefined), true)
  assert.equal(check(ready), false)
  assert.equal(check({ ...ready, revision: 'old' }), true)
  assert.equal(check({ ...ready, stopped: true }), true)
  assert.equal(check({ ...ready, api: { client: { isReady: () => false } } }), false)
  assert.equal(
    check({ ...ready, lastError: 'degraded', api: { client: { isReady: () => false } } }),
    true
  )
})
