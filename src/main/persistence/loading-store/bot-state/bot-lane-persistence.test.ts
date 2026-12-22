import { expect, it } from 'vitest'
import { fixture } from '../profile-writing/profile-state-delayed-authority-fixture'
import { makeTestBot } from '../../../../shared/bots/bot.test-fixture'

it('commits the Home lane and bot pointer together and restores both after a failed write', async () => {
  const { store, authority, readState } = await fixture()
  const bot = makeTestBot({ agent: 'claude', chatSessionId: 'old-home' })
  store.saveBot(bot)
  await store.flushPendingOrThrowAsync()
  const home = store
    .getBotLanes()
    .lanes.find((lane) => lane.botId === bot.id && lane.homeOf === 'owner')!
  await store.saveBotLane(
    { ...home, currentChatId: 'new-home', defaults: { agent: 'codex' }, version: home.version + 1 },
    home.version
  )
  const saved = readState()
  const savedBot = saved.bots.find((entry: { id: string }) => entry.id === bot.id)
  expect(savedBot).toMatchObject({ chatSessionId: 'new-home', chatAgent: 'codex' })
  expect(
    saved.botLanes.lanes.find((entry: { id: string }) => entry.id === home.id).currentChatId
  ).toBe('new-home')
  const current = store.getBotLanes().lanes.find((lane) => lane.id === home.id)!
  authority.failNextWrite()
  await expect(
    store.saveBotLane(
      {
        ...current,
        currentChatId: 'orphan',
        defaults: { agent: 'claude' },
        version: current.version + 1
      },
      current.version
    )
  ).rejects.toThrow()
  expect(store.getBots().find((entry) => entry.id === bot.id)).toMatchObject({
    chatSessionId: 'new-home',
    chatAgent: 'codex',
    chatStartedAt: savedBot.chatStartedAt
  })
  expect(store.getBotLanes().lanes.find((entry) => entry.id === home.id)?.currentChatId).toBe(
    'new-home'
  )
  await expect(
    store.saveBotLane({ ...current, version: current.version + 1 }, home.version)
  ).rejects.toThrow('lane_version_conflict')
  expect(store.removeBot({ id: bot.id, hostId: bot.hostId })).toBe(true)
  expect(store.getBotLanes().lanes.filter((lane) => lane.botId === bot.id)).toEqual([])
  expect(store.getBotLanes().memberships.filter((entry) => entry.laneId === home.id)).toEqual([])
})
