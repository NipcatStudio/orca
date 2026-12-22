import { describe, expect, it } from 'vitest'
import { laneFixture } from './bot-lane.test-fixture'
import {
  emptyBotLanes,
  projectBotHomeLanes,
  replaceBotLane
} from '../persistence/loading-store/bot-state/bot-lane-state'
import { makeTestBot } from '#shared/bots/core/bot.test-fixture'
import { BotItemsStore } from './items/bot-items-store'
import { BOT_ITEMS_MIGRATIONS } from './items/bot-items-schema'
import SyncDatabase from '../sqlite/sync-database'
import { migrateSqliteSchema } from '../sqlite/sqlite-schema-write-floor'
import { buildBotPreamble } from './turns/bot-preamble'
import { assertLanePeople } from './bot-lane-mail'

describe('durable lane invariants', () => {
  it('reserves active slugs per person, retains retired generations and releases archived slugs', () => {
    const original = laneFixture()
    const first = replaceBotLane(emptyBotLanes(), original)
    expect(() => replaceBotLane(first, laneFixture({ id: 'duplicate' }))).toThrow(
      'lane_slug_in_use'
    )
    expect(
      replaceBotLane(
        first,
        laneFixture({ id: 'teammate', currentChatId: null, homeOf: { accountId: 'person' } })
      ).lanes
    ).toHaveLength(2)
    const reset = replaceBotLane(first, {
      ...original,
      currentChatId: 'chat-two',
      version: 2,
      updatedAt: 2
    })
    expect(reset.memberships).toEqual([
      {
        laneId: 'lane-1',
        chatId: 'chat-one',
        generation: 1,
        status: 'retired',
        startedAt: 1,
        retiredAt: 2
      },
      { laneId: 'lane-1', chatId: 'chat-two', generation: 2, status: 'current', startedAt: 2 }
    ])
    const archived = replaceBotLane(reset, {
      ...original,
      currentChatId: 'chat-two',
      version: 3,
      state: 'archived'
    })
    expect(
      replaceBotLane(archived, laneFixture({ id: 'replacement', currentChatId: null })).lanes.map(
        (lane) => lane.id
      )
    ).toEqual(['lane-1', 'replacement'])
    expect(() =>
      replaceBotLane(first, laneFixture({ id: 'home', slug: 'home', state: 'archived' }))
    ).toThrow('lane_home_reserved')
  })

  it('projects independent owner and accepted teammate homes and keeps their identities on reset', () => {
    const bot = makeTestBot({
      chatSessionId: 'owner-chat',
      shares: [
        {
          kind: 'account',
          shareId: 'share',
          accountId: 'person',
          email: 'person@example.com',
          addedAt: 1,
          acceptedAt: 2,
          homeSessionId: 'person-chat'
        }
      ]
    })
    const first = projectBotHomeLanes(emptyBotLanes(), [bot], 1)
    expect(first.lanes.map((lane) => [lane.homeOf, lane.currentChatId])).toEqual([
      ['owner', 'owner-chat'],
      [{ accountId: 'person' }, 'person-chat']
    ])
    const reset = projectBotHomeLanes(first, [{ ...bot, chatSessionId: 'next-chat' }], 2)
    expect(reset.lanes[0]).toMatchObject({
      id: first.lanes[0]!.id,
      currentChatId: 'next-chat',
      version: 2
    })
    expect(reset.lanes[1]).toEqual(first.lanes[1])
  })

  it('refuses cross-person and cross-bot lane mail', () => {
    expect(() => assertLanePeople(laneFixture(), 'bot-1', ['teammate'])).toThrow(
      'lane_access_denied'
    )
    expect(() => assertLanePeople(laneFixture(), 'other-bot', null)).toThrow('lane_access_denied')
    expect(() =>
      assertLanePeople(laneFixture({ homeOf: { accountId: 'a' } }), 'bot-1', ['b'])
    ).toThrow('lane_access_denied')
    expect(() =>
      assertLanePeople(laneFixture({ homeOf: { accountId: 'a' } }), 'bot-1', ['a'])
    ).not.toThrow()
  })

  it('keeps charter below soul and above name line without modifying source text', () => {
    const soul = 'A permanent identity.'
    const text = buildBotPreamble({
      name: 'Bot',
      agent: 'codex',
      soul,
      memory: null,
      lane: laneFixture({ defaults: { repoId: 'repo-1', worktreeSelector: 'wt-tools' } })
    })
    expect(text.indexOf('## Lane Charter (Tools / tools)')).toBeGreaterThan(
      text.indexOf('## SOUL.md')
    )
    expect(text.indexOf('## Lane Charter (Tools / tools)')).toBeLessThan(
      text.indexOf('Your name is Bot.')
    )
    expect(text).toContain('Keep work in this lane.')
    expect(text).toContain('Default repository: repo-1')
    expect(text).toContain('Default workspace: wt-tools')
    expect(soul).toBe('A permanent identity.')
    expect(
      buildBotPreamble({ name: 'Worker', agent: 'codex', soul: null, memory: null })
    ).not.toContain('## Lane Charter')
  })

  it('migrates old items and refuses an older writer after adding lane ownership', () => {
    const db = new SyncDatabase(':memory:')
    try {
      expect(migrateSqliteSchema(db, BOT_ITEMS_MIGRATIONS.slice(0, 8))).toBe('current')
      expect(migrateSqliteSchema(db, BOT_ITEMS_MIGRATIONS)).toBe('current')
      expect(
        db.prepare("SELECT name FROM pragma_table_info('items') WHERE name = 'lane_id'").get()
      ).toEqual({ name: 'lane_id' })
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_items_owner_lane'").get()
      ).toEqual({ name: 'idx_items_owner_lane' })
      expect(migrateSqliteSchema(db, BOT_ITEMS_MIGRATIONS.slice(0, 8))).toBe('read-only')
    } finally {
      db.close()
    }
  })

  it('reassigns with version fencing and keeps creation provenance and audit history', () => {
    const store = BotItemsStore.open(':memory:')
    const actor = { kind: 'bot', botId: 'bot-1', chatId: 'chat-one' } as const
    try {
      const { uid } = store.add(
        {
          ownerBotId: 'bot-1',
          chatId: 'chat-one',
          laneId: 'lane-1',
          source: { kind: 'chat', title: 'Original' },
          title: 'Task',
          status: 'working',
          links: []
        },
        actor,
        1
      )
      const version = store.get(uid)!.version
      store.set(uid, { laneId: 'lane-2', expectedVersion: version }, actor, 2)
      expect(store.get(uid)).toMatchObject({
        laneId: 'lane-2',
        chatId: 'chat-one',
        version: version + 1
      })
      expect(store.events(uid, 0, 100).at(-1)).toMatchObject({
        kind: 'reassigned_lane',
        data: { from: 'lane-1', to: 'lane-2' }
      })
      expect(() =>
        store.set(uid, { laneId: 'lane-3', expectedVersion: version }, actor, 3)
      ).toThrow('changed')
      expect(
        store.list({ botId: 'bot-1', laneId: 'lane-1', statuses: ['working'], limit: 10 }).items
      ).toEqual([])
      expect(
        store
          .list({ botId: 'bot-1', laneId: 'lane-2', statuses: ['working'], limit: 10 })
          .items.map((item) => item.uid)
      ).toEqual([uid])
      store.ownerComment(uid, 'Continue in the dedicated lane.', { kind: 'owner' }, [], 4)
      expect(store.owedMail(0).mails.at(-1)?.changes[0]?.item).toMatchObject({
        laneId: 'lane-2',
        chatId: 'chat-one'
      })
    } finally {
      store.dispose()
    }
  })
  it('promotes only unassigned open items without changing their provenance, version, events or links', () => {
    const store = BotItemsStore.open(':memory:')
    const actor = { kind: 'bot', botId: 'bot-1', chatId: 'original' } as const
    try {
      const add = (status: 'working', accounts?: string[]) =>
        store.add(
          {
            ownerBotId: 'bot-1',
            chatId: 'original',
            source: { kind: 'chat', title: 'Original' },
            title: status,
            status,
            links: [],
            actsForAccounts: accounts
          },
          actor
        ).uid
      const open = add('working')
      const other = add('working', ['teammate'])
      const closed = add('working')
      store.set(closed, { status: 'done', note: 'Finished' }, actor)
      const before = store.get(open)!
      const events = store.events(open, 0, 100)
      expect(store.promoteChatItems('bot-1', 'original', 'lane-1', null)).toBe(1)
      expect(store.get(open)).toEqual({ ...before, laneId: 'lane-1' })
      expect(store.events(open, 0, 100)).toEqual(events)
      expect(store.get(other)?.laneId).toBeNull()
      expect(store.get(closed)?.laneId).toBeNull()
      expect(store.promoteChatItems('bot-1', 'original', 'lane-2', null)).toBe(0)
    } finally {
      store.dispose()
    }
  })

  it('groups owedMail by (action, ownerBotId, lane_id ?? chat_id) across resets and lane reassignments', () => {
    const store = BotItemsStore.open(':memory:')
    const actor = { kind: 'bot', botId: 'bot-1', chatId: 'gen-1' } as const
    try {
      const first = store.add(
        {
          ownerBotId: 'bot-1',
          chatId: 'gen-1',
          laneId: 'lane-a',
          source: { kind: 'chat', title: 'Gen 1' },
          title: 'Item gen 1',
          status: 'working',
          links: []
        },
        actor
      ).uid
      const second = store.add(
        {
          ownerBotId: 'bot-1',
          chatId: 'gen-2',
          laneId: 'lane-a',
          source: { kind: 'chat', title: 'Gen 2' },
          title: 'Item gen 2',
          status: 'working',
          links: []
        },
        { kind: 'bot', botId: 'bot-1', chatId: 'gen-2' }
      ).uid
      const split = store.add(
        {
          ownerBotId: 'bot-1',
          chatId: 'gen-1',
          laneId: 'lane-b',
          source: { kind: 'chat', title: 'Gen 1' },
          title: 'Item in lane B',
          status: 'working',
          links: []
        },
        actor
      ).uid
      const legacy = store.add(
        {
          ownerBotId: 'bot-1',
          chatId: 'ephemeral-chat',
          source: { kind: 'chat', title: 'Ephemeral' },
          title: 'Legacy item',
          status: 'working',
          links: []
        },
        { kind: 'bot', botId: 'bot-1', chatId: 'ephemeral-chat' }
      ).uid
      store.ownerStatus({ uids: [first, second, split, legacy], to: 'planned' }, { kind: 'owner' })
      const groups = store
        .owedMail(0)
        .mails.map((mail) => mail.changes.map((entry) => entry.item.uid).sort())
      expect(groups).toEqual([[first, second].sort(), [split], [legacy]])
    } finally {
      store.dispose()
    }
  })
})
