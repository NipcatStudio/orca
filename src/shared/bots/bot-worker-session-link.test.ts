import { expect, it } from 'vitest'
import { chatPaneKey } from '../agent-session/view/chat-pane-address'
import type { BotChatTreeChat, BotChatTreeWorker } from './chat-tree/bot-chat-tree'
import { makeTestBotItem } from './items/bot-item.test-fixture'
import type { BotItemLinkView } from './items/bot-items'
import type { BotLaneView } from './bot-lanes'
import { resolveBotWorkerSessionLink } from './bot-worker-session-link'

function lane(overrides: Partial<BotLaneView>): BotLaneView {
  return {
    id: 'lane-tools',
    botId: 'bot-1',
    homeOf: 'owner',
    slug: 'tools',
    name: 'Tools',
    purpose: 'Tools',
    charterRevision: 1,
    currentChatId: 'tools-chat',
    currentSessionId: 'tools-chat',
    state: 'active',
    sortOrder: 10,
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

function chat(chatId: string, workers: BotChatTreeWorker[], origin: 'home' | 'side' = 'side') {
  return {
    chatId,
    title: chatId,
    origin,
    live: 'idle',
    lastActiveAt: 1,
    unread: false,
    closed: false,
    running: workers,
    runningTotal: workers.length,
    finished: [],
    finishedTotal: 0,
    failedTotal: 0
  } satisfies BotChatTreeChat
}

function worker(dispatchId: string, paneKey?: string): BotChatTreeWorker {
  return { key: dispatchId, title: dispatchId, state: 'running', startedAt: 1, dispatchId, paneKey }
}

function dispatchLink(ref: string): BotItemLinkView {
  return {
    kind: 'dispatch',
    ref,
    latest: null,
    title: null,
    state: 'working',
    host: null,
    startedAt: null,
    settledAt: null,
    report: null,
    pr: null
  }
}

const LANES = [
  lane({}),
  lane({
    id: 'lane-home',
    slug: 'home',
    name: 'Home',
    currentChatId: 'home',
    currentSessionId: null
  })
]

it('finds a local worker by its orchestration Dispatch, with the item’s own lane', () => {
  const item = makeTestBotItem(42, {
    links: [dispatchLink('ctx-local')],
    lane: { id: 'lane-tools', slug: 'tools', name: 'Tools', state: 'active' }
  })
  const link = resolveBotWorkerSessionLink({
    sessionId: 'worker-local',
    contextDispatchId: 'ctx-local',
    chats: [chat('home', [worker('ctx-local')], 'home')],
    items: [item],
    lanes: LANES
  })
  expect(link.dispatchId).toBe('ctx-local')
  expect(link.items.map((entry) => entry.number)).toEqual([42])
  expect(link.lane?.slug).toBe('tools')
})

it('finds a worker on another computer by its pane key when this window has no context', () => {
  const remoteSession = 'remote-host-session'
  const item = makeTestBotItem(40, { links: [dispatchLink('ctx-remote')] })
  const link = resolveBotWorkerSessionLink({
    sessionId: remoteSession,
    contextDispatchId: null,
    chats: [
      chat('other', [worker('ctx-other', chatPaneKey('someone-else'))]),
      chat('tools-chat', [worker('ctx-remote', chatPaneKey(remoteSession))])
    ],
    items: [item],
    lanes: LANES
  })
  expect(link.dispatchId).toBe('ctx-remote')
  expect(link.items.map((entry) => entry.number)).toEqual([40])
  // No lane on the item: the lane whose chat dispatched it.
  expect(link.lane?.slug).toBe('tools')
})

it('names Home for a worker Home Chat dispatched, and nothing for an unrelated session', () => {
  const fromHome = resolveBotWorkerSessionLink({
    sessionId: 'w',
    contextDispatchId: 'ctx-home',
    chats: [chat('home', [worker('ctx-home')], 'home')],
    items: [],
    lanes: [lane({ id: 'lane-home', slug: 'home', name: 'Home', currentChatId: null })]
  })
  expect(fromHome.lane?.slug).toBe('home')

  const unrelated = resolveBotWorkerSessionLink({
    sessionId: 'stranger',
    contextDispatchId: null,
    chats: [chat('home', [worker('ctx-home', chatPaneKey('w'))], 'home')],
    items: [makeTestBotItem(1, { links: [dispatchLink('ctx-home')] })],
    lanes: LANES
  })
  expect(unrelated).toEqual({ dispatchId: null, items: [], lane: null })
})
