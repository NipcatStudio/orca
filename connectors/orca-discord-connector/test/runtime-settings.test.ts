import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configOf, type Item } from '../src/config.ts'
import { testHost } from './host.ts'
import { Account, reconnectNeeded } from '../src/account.ts'
import { sanitizeDraft } from '../src/draft.ts'
import { Runtime } from '../src/main.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { syncTopic } from '../src/topics.ts'
import { item, store } from './runtime-fixture.ts'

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

test('legacy topic defaults load inert without errors and are dropped from drafts', () => {
  const base = {
    guildId: '100000000000000000',
    forumId: '200000000000000000',
    ownerIds: ['300000000000000000']
  }
  const legacy = {
    ...base,
    defaultTopicAgent: 'pi',
    defaultTopicModel: 'deepseek/deepseek-flash',
    defaultTopicEffort: 'MAX'
  }
  const config = configOf(legacy)
  assert.deepEqual(
    [config.defaultTopicAgent, config.defaultTopicModel, config.defaultTopicEffort],
    ['pi', 'deepseek/deepseek-flash', 'max']
  )
  assert.equal(
    JSON.stringify(
      configOf({ ...base, defaultTopicAgent: '', defaultTopicModel: '', defaultTopicEffort: '' })
    ),
    JSON.stringify(configOf(base)),
    'stored configs without legacy overrides must keep their revision'
  )
  const garbage = configOf({
    ...base,
    defaultTopicAgent: 'not-an-agent',
    defaultTopicModel: 'bad model name',
    defaultTopicEffort: 'ludicrous'
  })
  assert.deepEqual(
    [garbage.defaultTopicAgent, garbage.defaultTopicModel, garbage.defaultTopicEffort],
    ['', '', '']
  )
  assert.equal(
    configOf(base).cardStyle,
    undefined,
    'default style must not change existing revisions'
  )
  assert.equal(configOf({ ...base, cardStyle: 'v2' }).cardStyle, 'v2')
  assert.equal(configOf({ ...base, cardStyle: 'classic' }).cardStyle, 'classic')
  assert.equal(configOf({ ...base, cardStyle: 'fancy' }).cardStyle, undefined)
  assert.equal(sanitizeDraft(base)?.cardStyle, 'v2')
  assert.equal(sanitizeDraft({ ...base, cardStyle: 'classic' })?.cardStyle, 'classic')
  const saved = sanitizeDraft({
    ...base,
    defaultTopicAgent: 'pi',
    defaultTopicModel: 'gpt-6.3-astra',
    defaultTopicEffort: 'high',
    streamProgress: 'thinking'
  })
  assert.equal(saved?.streamProgress, 'thinking')
  assert.deepEqual(
    [
      saved?.guildId,
      ['defaultTopicAgent', 'defaultTopicModel', 'defaultTopicEffort'].filter(
        (key) => key in (saved ?? {})
      )
    ],
    ['100000000000000000', []]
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
