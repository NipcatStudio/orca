import assert from 'node:assert/strict'
import { test } from 'node:test'
import { botItemSyncOptions } from '../../../src/shared/bots/bot-item-sync-options.ts'
import { configOf } from '../src/config.ts'
import { sanitizeDraft } from '../src/draft.ts'
import { ItemOverrides } from '../src/item-overrides.ts'
import { resolveItemSyncPolicy } from '../src/sync-policy.ts'
import { memoryStorage } from './host.ts'

const legacy = {
  guildId: '100000000000000000',
  forumId: '200000000000000000',
  ownerIds: ['300000000000000000']
}
const policy = { enabledLanesByBot: { a: ['work'] }, enabledHomeByBot: { b: true } }

test('legacy connections start closed and only bound Bots retain valid opt-ins', () => {
  assert.deepEqual(configOf(legacy).outboundSync, {
    defaultSync: false,
    enabledLanesByBot: {},
    enabledHomeByBot: {}
  })
  const config = configOf(
    {
      ...legacy,
      forumBindings: [{ botId: 'b', forumChannelId: '400000000000000000' }],
      outboundSync: {
        defaultSync: 'true',
        enabledLanesByBot: { a: [' work ', '', 'work', 1, 'bad lane'], b: null, other: ['work'] },
        enabledHomeByBot: { a: 1, b: true, other: true, '': true }
      }
    },
    'a'
  )
  assert.deepEqual(config.outboundSync, { defaultSync: false, ...policy })
  assert.deepEqual(sanitizeDraft(config)?.outboundSync, config.outboundSync)
  assert.deepEqual(
    configOf({ ...legacy, outboundSync: policy }, 'a').outboundSync?.enabledHomeByBot,
    {}
  )
})

test('manual decisions precede topic retention, then independent Bot lane and Home defaults', () => {
  const lane = { ownerBotId: 'a', laneId: 'work' }
  const home = { ownerBotId: 'a', laneId: null }
  assert.deepEqual(resolveItemSyncPolicy(home, undefined, false), {
    enabled: false,
    reason: 'default_off',
    override: 'inherit'
  })
  assert.deepEqual(resolveItemSyncPolicy(home, undefined, false, 'on'), {
    enabled: true,
    reason: 'override_on',
    override: 'on'
  })
  assert.deepEqual(resolveItemSyncPolicy(lane, policy, true, 'off'), {
    enabled: false,
    reason: 'override_off',
    override: 'off'
  })
  assert.equal(resolveItemSyncPolicy(lane, policy, true).reason, 'existing_topic')
  assert.equal(resolveItemSyncPolicy(lane, policy, false).reason, 'lane_enabled')
  assert.equal(resolveItemSyncPolicy({ ...lane, ownerBotId: 'b' }, policy, false).enabled, false)
  assert.equal(resolveItemSyncPolicy({ ownerBotId: 'b' }, policy, false).reason, 'home_enabled')
  assert.equal(resolveItemSyncPolicy(home, { defaultSync: true }, false).enabled, true)
})

test('core defaults match the native item view by lane ID, including Home and unassigned items', () => {
  const lanes = [
    { id: 'h', name: 'Home', slug: 'home', state: 'active', externalSyncDefault: true },
    { id: 'w', name: 'Work', slug: 'work', state: 'active', externalSyncDefault: true },
    { id: 'p', name: 'Private', slug: 'private', state: 'active', externalSyncDefault: false }
  ] as const
  const byId = new Map(lanes.map((l) => [l.id, l]))
  for (const lane of [...lanes, null]) {
    for (const externalSync of ['on', 'off', 'inherit', undefined] as const) {
      const item = { ownerBotId: 'a', laneId: lane?.id ?? null, externalSync }
      const native = botItemSyncOptions(
        externalSync ?? 'inherit',
        lane,
        '',
        (_, fallback) => fallback
      )
      const state = resolveItemSyncPolicy(item, undefined, false, 'inherit', byId)
      assert.equal(state.enabled, native.enabled)
      assert.equal(
        state.enabled,
        externalSync === 'on' || (externalSync !== 'off' && !!lane?.externalSyncDefault)
      )
    }
  }
  const home = { ownerBotId: 'a', laneId: 'h', externalSync: 'inherit' } as const
  assert.equal(
    resolveItemSyncPolicy(home, undefined, false, 'inherit', byId).reason,
    'home_enabled'
  )
  assert.equal(
    resolveItemSyncPolicy({ ...home, laneId: 'home' }, undefined, false, 'inherit', byId).enabled,
    false
  )
  assert.equal(resolveItemSyncPolicy(home, undefined, true, 'off', byId).reason, 'override_off')
  assert.equal(
    resolveItemSyncPolicy(home, undefined, true, 'inherit', byId).reason,
    'existing_topic'
  )
  assert.equal(
    resolveItemSyncPolicy({ ...home, externalSync: 'off' }, { defaultSync: true }, true, 'on', byId)
      .enabled,
    false
  )
  assert.equal(
    resolveItemSyncPolicy({ ...home, externalSync: 'on' }, undefined, false, 'off', byId).enabled,
    true
  )
})

test('concurrent overrides survive restart and a failed write never discards a pause', async () => {
  const storage = memoryStorage()
  const overrides = new ItemOverrides(storage)
  await Promise.all([
    overrides.set('a', '1', 'off'),
    overrides.set('a', '2', 'on'),
    overrides.set('b', '1', 'on')
  ])
  const next = new ItemOverrides(storage)
  assert.deepEqual(
    [...(await next.read('a'))],
    [
      ['1', 'off'],
      ['2', 'on']
    ]
  )
  await next.set('a', '2', 'inherit')
  await assert.rejects(next.set('a', 'x'.repeat(256 * 1024), 'on'), /storage is full/)
  assert.deepEqual([...(await next.read('a'))], [['1', 'off']])
  assert.deepEqual([...(await next.read('b'))], [['1', 'on']])
  await next.set('a', '1', 'inherit')
  assert.equal((await next.read('a')).size, 0)
})
