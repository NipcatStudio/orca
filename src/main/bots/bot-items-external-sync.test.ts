import { expect, it, vi } from 'vitest'
import { BOT_ITEM_OWNER_EXTERNAL_SYNC_METHOD as sync } from '../runtime/rpc/methods/bots-items-owner-external-sync'
import { LOCAL_CLI_RPC_CALLER } from '../runtime/rpc/callers/rpc-caller-identity'
import { pluginChannelBotItems } from '../plugins/local-channels/plugin-channel-bot-items'
import { PLUGIN_HOST_API as api } from '#shared/plugins/workers/plugin-host-api'
import { BotItemsAdd, BotItemsSet } from '#shared/rpc-contract/bots-items-params'
import { BotItemSchema } from '#shared/bots/items/bot-item-schema'
import { createBotLane, editBotLane } from './bot-lanes'
import { routingFixture, OLD } from './bot-lane-routing.test-fixture'
import SyncDatabase from '../sqlite/sync-database'
import { migrateSqliteSchema } from '../sqlite/sqlite-schema-write-floor'
import { BOT_ITEMS_MIGRATIONS } from './items/bot-items-schema'
import { itemRecordOf } from './items/bot-items-rows'

it('upgrades v9, preserves the v9 writer and reads absent or unknown policies as inherit', () => {
  const db = new SyncDatabase(':memory:')
  try {
    const old = BOT_ITEMS_MIGRATIONS.slice(0, 9)
    migrateSqliteSchema(db, old)
    db.exec(`INSERT INTO items(uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id, last_activity_at, created_at, updated_at)
      VALUES ('one', 1, 'bot', 'home', '{}', 'Review', 'planned', 1, 1, 1, 1, 1)`)
    migrateSqliteSchema(db, BOT_ITEMS_MIGRATIONS)
    expect(db.pragma('user_version', { simple: true })).toBe(10)
    expect(migrateSqliteSchema(db, old)).toBe('newer')
    const read = () => db.prepare('SELECT * FROM items').get()!
    expect(read().external_sync).toBeNull()
    expect(itemRecordOf(read()).externalSync).toBe('inherit')
    db.exec("UPDATE items SET external_sync = 'unknown'")
    expect(itemRecordOf(read()).externalSync).toBe('inherit')
  } finally {
    db.close()
  }
})

it('persists lane defaults including a Home edit and invalidates inherited items', async () => {
  const fixture = routingFixture()
  const { runtime, bot } = fixture
  const notify = vi.fn()
  Object.assign(runtime.parts.bots, { notifyBotsChanged: notify })
  Object.assign(runtime.parts.host, {
    requireStore: () => ({ getBotLanes: () => fixture.state, saveBotLane: fixture.put })
  })
  const lane = await createBotLane(runtime, bot, 'owner', {
    name: 'Review',
    slug: 'review',
    purpose: 'Review changes',
    externalSyncDefault: true
  })
  expect(fixture.state.lanes.find((row) => row.id === lane.id)?.externalSyncDefault).toBe(true)
  await editBotLane(runtime, bot, 'owner', 'review', { externalSyncDefault: false })
  expect(fixture.state.lanes.find((row) => row.id === lane.id)).toMatchObject({
    externalSyncDefault: false,
    version: 2,
    charterRevision: 2
  })
  expect(notify).toHaveBeenLastCalledWith({ botIds: [bot.id], kinds: ['bot', 'chats', 'items'] })
  await editBotLane(runtime, bot, 'owner', 'home', { externalSyncDefault: true })
  expect(fixture.state.lanes.find((row) => row.slug === 'home')?.externalSyncDefault).toBe(true)
})

it('fences stale owner requests and shares one audited policy with agent writes', async () => {
  const { items, bot, runtime, context } = routingFixture()
  const actor = { kind: 'bot', botId: bot.id, chatId: OLD } as const
  const { uid } = items.add(
    {
      ownerBotId: bot.id,
      chatId: OLD,
      title: 'Task',
      source: { kind: 'chat', title: null },
      status: 'working',
      links: [],
      externalSync: 'on'
    },
    actor
  )
  expect(items.get(uid)?.externalSync).toBe('on')
  items.set(uid, { externalSync: 'off' }, actor)
  const change = vi.spyOn(runtime.parts.bots.botItems, 'changed')
  const request = { botId: bot.id, item: uid, expectedVersion: 2, externalSync: 'inherit' } as const
  expect(BotItemsAdd.safeParse({ title: 'Task', externalSync: 'bad' }).success).toBe(false)
  expect(BotItemsSet.safeParse({ item: uid, externalSync: 'bad' }).success).toBe(false)
  expect(sync.params.safeParse({ ...request, externalSync: 'bad' }).success).toBe(false)
  expect(sync.params.safeParse({ ...request, expectedVersion: '2' }).success).toBe(false)
  expect(sync.params.safeParse({ ...request, expectedVersion: 0 }).success).toBe(false)
  await expect(sync.handler({ ...request, expectedVersion: 1 }, context)).rejects.toMatchObject({
    code: 'item_changed'
  })
  await expect(
    sync.handler(request, { ...context, caller: LOCAL_CLI_RPC_CALLER })
  ).rejects.toThrow()
  await expect(sync.handler({ ...request, botId: 'another' }, context)).rejects.toMatchObject({
    code: 'not_found'
  })
  const { item } = await sync.handler(request, context)
  expect(BotItemSchema.parse(item)).toMatchObject({ externalSync: 'inherit', version: 3 })
  expect(change).toHaveBeenCalledWith([expect.objectContaining({ uid, externalSync: 'inherit' })])
  expect(
    items
      .events(uid, 0, 10)
      .slice(1)
      .map((row) => row.data.fields)
  ).toEqual([
    { externalSync: { from: 'on', to: 'off' } },
    { externalSync: { from: 'off', to: 'inherit' } }
  ])
})

it('limits worker policy edits to open items of its bot and projects the result', async () => {
  const { runtime, bot, remote, items, state } = routingFixture()
  Object.assign(runtime.parts.bots.botItems, { sendOwedMail: async () => {} })
  const svc = pluginChannelBotItems({
    runtime,
    requirePlugin: () => {},
    botRunsPlugin: (_, id) => id === bot.id,
    itemRunsPlugin: (_, item) => item.ownerBotId === bot.id,
    items: () => remote,
    lanes: () => state.lanes.map((lane) => ({ ...lane, externalSyncDefault: true }))
  })
  const pluginKey = 'demo.channel'
  const botId = bot.id
  const { itemUid: owned } = await svc.addItem({
    pluginKey,
    botId,
    laneId: 'lane-1',
    title: 'Task',
    text: 'Start',
    externalSync: 'off'
  })
  expect(items.get(owned)?.externalSync).toBe('off')
  const params = { pluginKey, itemUid: owned, externalSync: 'on' } as const
  const change = vi.spyOn(runtime.parts.bots.botItems, 'changed')
  const addSpec = api['channel.botItems.add']
  expect(addSpec.paramsSince).toEqual({ externalSync: 14 })
  expect(
    addSpec.params.parse({ botId, title: 'Task', text: 'Start', externalSync: 'off' }).externalSync
  ).toBe('off')
  expect(api['channel.botItems.setExternalSync'].since).toBe(14)
  expect((await svc.setItemExternalSync(params)).item.externalSync).toBe('on')
  expect(change).toHaveBeenCalledWith([expect.objectContaining({ uid: owned })])
  const got = await svc.getItem(params)
  expect(api['channel.botItems.get'].result.parse(got).item?.externalSync).toBe('on')
  const listed = await svc.listItems({ pluginKey, botId, limit: 10, openOnly: true })
  expect(api['channel.botItems.list'].result.parse(listed).items[0]?.externalSync).toBe('on')
  expect((await svc.itemViews({ pluginKey, itemUids: [owned] })).items[0]?.externalSync).toBe('on')
  expect((await svc.botLanes({ pluginKey, botId })).lanes[0]?.externalSyncDefault).toBe(true)
  const actor = { kind: 'bot', botId, chatId: OLD } as const
  items.set(owned, { status: 'done', note: 'Finished' }, actor)
  await expect(svc.setItemExternalSync(params)).rejects.toMatchObject({ code: 'item_closed' })
  const foreign = items.add(
    {
      ownerBotId: 'other',
      chatId: OLD,
      title: 'Private',
      source: { kind: 'chat', title: null },
      status: 'planned',
      links: []
    },
    { ...actor, botId: 'other' }
  )
  await expect(svc.setItemExternalSync({ ...params, itemUid: foreign.uid })).rejects.toThrow(
    'belongs'
  )
  expect(items.get(foreign.uid)?.externalSync).toBe('inherit')
})
