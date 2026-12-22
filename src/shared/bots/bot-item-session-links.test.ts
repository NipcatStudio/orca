import { expect, it } from 'vitest'
import { makeTestBotItem } from './items/bot-item.test-fixture'
import type { BotItemLinkView } from './items/bot-items'
import { botItemsLinkedToLane, botItemsLinkedToSession } from './bot-item-session-links'

function dispatchLink(ref: string, latest: string | null = null): BotItemLinkView {
  return {
    kind: 'dispatch',
    ref,
    latest,
    title: null,
    state: 'working',
    host: null,
    startedAt: null,
    settledAt: null,
    report: null,
    pr: null
  }
}

const HOME = makeTestBotItem(1, { chat: { id: 'chat-home', kind: 'home', title: 'Home' } })
const WORKER_ITEM = makeTestBotItem(2, {
  chat: { id: 'chat-worker', kind: 'chat', title: 'Worker chat' },
  links: [dispatchLink('dispatch-1', 'dispatch-2')]
})
const OTHER = makeTestBotItem(3, { chat: { id: 'chat-other', kind: 'chat', title: 'Other' } })
const LANE_GEN1 = makeTestBotItem(4, {
  chat: { id: 'chat-lane-gen1', kind: 'chat', title: 'Lane gen 1' },
  lane: { id: 'lane-tools', slug: 'tools', name: 'Orca tools', state: 'active' }
})
const LANE_GEN2 = makeTestBotItem(5, {
  chat: { id: 'chat-lane-gen2', kind: 'chat', title: 'Lane gen 2' },
  lane: { id: 'lane-tools', slug: 'tools', name: 'Orca tools', state: 'active' },
  links: [dispatchLink('dispatch-lane-1')]
})
const OTHER_LANE = makeTestBotItem(6, {
  chat: { id: 'chat-lane-other', kind: 'chat', title: 'Other lane' },
  lane: { id: 'lane-ue', slug: 'ue', name: 'UE', state: 'active' }
})

it('finds the items a session made and the one its Dispatch works on', () => {
  // A chat's own items, in list order.
  expect(botItemsLinkedToSession([HOME, WORKER_ITEM, OTHER], 'chat-home', null)).toEqual([HOME])
  // A worker session links its item through the Dispatch, including the lineage's newest.
  expect(botItemsLinkedToSession([HOME, WORKER_ITEM, OTHER], 'chat-worker', 'dispatch-1')).toEqual([
    WORKER_ITEM
  ])
  expect(botItemsLinkedToSession([HOME, WORKER_ITEM, OTHER], 'chat-worker', 'dispatch-2')).toEqual([
    WORKER_ITEM
  ])
})

it('links an item by Dispatch alone when the worker runs in its own session', () => {
  expect(
    botItemsLinkedToSession([HOME, WORKER_ITEM, OTHER], 'session-worker-pane', 'dispatch-1')
  ).toEqual([WORKER_ITEM])
  expect(
    botItemsLinkedToSession([HOME, WORKER_ITEM, OTHER], 'session-worker-pane', 'dispatch-2')
  ).toEqual([WORKER_ITEM])
})

it('finds items belonging to a lane across generations and via Dispatch without duplicates', () => {
  const all = [HOME, WORKER_ITEM, LANE_GEN1, LANE_GEN2, OTHER_LANE]
  expect(botItemsLinkedToLane(all, 'lane-tools', null)).toEqual([LANE_GEN1, LANE_GEN2])
  // Dispatch-only match adds an un-laned item once alongside the lane's own items.
  expect(botItemsLinkedToLane(all, 'lane-tools', 'dispatch-1')).toEqual([
    WORKER_ITEM,
    LANE_GEN1,
    LANE_GEN2
  ])
  // Matching both laneId and dispatchId keeps the item once in list order.
  expect(botItemsLinkedToLane(all, 'lane-tools', 'dispatch-lane-1')).toEqual([LANE_GEN1, LANE_GEN2])
  expect(botItemsLinkedToLane(all, 'lane-missing', null)).toEqual([])
})

it('counts an item that both made the chat and is linked by its Dispatch once', () => {
  expect(botItemsLinkedToSession([WORKER_ITEM], 'chat-worker', 'dispatch-1')).toEqual([WORKER_ITEM])
})

it('links nothing for a session with neither a chat nor a Dispatch', () => {
  expect(botItemsLinkedToSession([HOME, WORKER_ITEM], 'chat-missing', null)).toEqual([])
  expect(botItemsLinkedToSession([HOME, WORKER_ITEM], 'chat-missing', 'dispatch-missing')).toEqual(
    []
  )
  expect(botItemsLinkedToSession([], 'chat-home', 'dispatch-1')).toEqual([])
})
