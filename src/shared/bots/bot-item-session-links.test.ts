import { expect, it } from 'vitest'
import { makeTestBotItem } from './bot-item.test-fixture'
import type { BotItemLinkView } from './bot-items'
import { botItemsLinkedToSession } from './bot-item-session-links'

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
