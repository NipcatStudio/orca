import { describe, expect, it } from 'vitest'
import type { BotChatTreeChat, BotChatTreeWorker } from './chat-tree/bot-chat-tree'
import { makeTestBotItem } from './items/bot-item.test-fixture'
import type { BotItemLinkView } from './items/bot-items'
import type { BotLaneView } from './bot-lanes'
import {
  laneWorkersByAffiliation,
  partitionBotChatsByLanes,
  resolveSessionBotLane,
  sortPinnedBotLanes,
  suggestBotLaneSlug,
  summarizeLaneItemStatus
} from './bot-lane-chat-membership'

function makeLane(overrides: Partial<BotLaneView> = {}): BotLaneView {
  return {
    id: 'lane-1',
    botId: 'bot-1',
    homeOf: 'owner',
    slug: 'tools',
    name: 'Tools',
    purpose: 'Tool maintenance',
    charterRevision: 1,
    currentChatId: 'chat-tools-2',
    currentSessionId: 'chat-tools-2',
    state: 'active',
    sortOrder: 10,
    version: 1,
    createdAt: 10,
    updatedAt: 10,
    memberships: [
      {
        laneId: 'lane-1',
        chatId: 'chat-tools-1',
        generation: 1,
        status: 'retired',
        startedAt: 1,
        retiredAt: 5
      },
      { laneId: 'lane-1', chatId: 'chat-tools-2', generation: 2, status: 'current', startedAt: 5 }
    ],
    ...overrides
  }
}

function makeChat(chatId: string, overrides: Partial<BotChatTreeChat> = {}): BotChatTreeChat {
  return {
    chatId,
    title: chatId,
    origin: 'side',
    live: 'idle',
    lastActiveAt: 100,
    unread: false,
    closed: false,
    running: [],
    runningTotal: 0,
    finished: [],
    finishedTotal: 0,
    failedTotal: 0,
    ...overrides
  }
}

function makeWorker(key: string, overrides: Partial<BotChatTreeWorker> = {}): BotChatTreeWorker {
  return {
    key,
    title: key,
    state: 'running',
    startedAt: 100,
    dispatchId: key,
    worktreeId: 'shared-wt',
    ...overrides
  }
}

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

describe('bot-lane-chat-membership', () => {
  it('pins home first, orders active lanes by sortOrder, and omits archived lanes', () => {
    const home = makeLane({ id: 'home', slug: 'home', name: 'Home', sortOrder: 99 })
    const second = makeLane({ id: 'b', slug: 'b', sortOrder: 20 })
    const first = makeLane({ id: 'a', slug: 'a', sortOrder: 5 })
    const archived = makeLane({ id: 'old', slug: 'old', state: 'archived', sortOrder: 1 })
    expect(sortPinnedBotLanes([second, archived, home, first]).map((lane) => lane.id)).toEqual([
      'home',
      'a',
      'b'
    ])
  })

  it('resolves active and retired memberships across /clear sessions', () => {
    const lane = makeLane({
      currentChatId: 'chat-tools-2',
      currentSessionId: 'chat-tools-2-cleared'
    })
    expect(resolveSessionBotLane([lane], 'chat-tools-2-cleared')).toEqual({
      lane,
      status: 'current'
    })
    expect(resolveSessionBotLane([lane], 'chat-tools-1')).toEqual({ lane, status: 'retired' })
    expect(resolveSessionBotLane([lane], 'ephemeral-1')).toBeNull()
  })

  it('partitions chats strictly by lane membership and never merges by workspace or title', () => {
    const home = makeLane({
      id: 'lane-home',
      slug: 'home',
      name: 'Home',
      currentChatId: 'chat-home',
      currentSessionId: 'chat-home',
      memberships: [
        { laneId: 'lane-home', chatId: 'chat-home', generation: 1, status: 'current', startedAt: 1 }
      ]
    })
    const tools = makeLane({ id: 'lane-tools', slug: 'tools', name: 'Tools' })
    const archived = makeLane({
      id: 'lane-old',
      slug: 'old',
      name: 'Old',
      state: 'archived',
      currentChatId: 'chat-old',
      currentSessionId: null,
      memberships: [
        { laneId: 'lane-old', chatId: 'chat-old', generation: 1, status: 'current', startedAt: 1 }
      ]
    })
    const homeChat = makeChat('chat-home', { origin: 'home' })
    const currentTools = makeChat('chat-tools-2', { title: 'Tools' })
    const retiredTools = makeChat('chat-tools-1', { title: 'Tools', closed: true })
    const archivedChat = makeChat('chat-old', { title: 'Old' })
    const sameTitleEphemeral = makeChat('chat-ephemeral', { title: 'Tools' })

    const result = partitionBotChatsByLanes(
      [homeChat, currentTools, retiredTools, archivedChat, sameTitleEphemeral],
      [tools, archived, home]
    )
    expect(result.activeLanes.map((lane) => lane.id)).toEqual(['lane-home', 'lane-tools'])
    expect(result.chatByLaneId.get('lane-home')?.chatId).toBe('chat-home')
    expect(result.chatByLaneId.get('lane-tools')?.chatId).toBe('chat-tools-2')
    expect(result.retiredChats.map((entry) => entry.chat.chatId)).toEqual([
      'chat-tools-1',
      'chat-old'
    ])
    expect(result.ephemeralChats.map((chat) => chat.chatId)).toEqual(['chat-ephemeral'])
  })

  it('attributes workers by Dispatch and laneId without merging identical workspaces or titles', () => {
    const laneA = makeLane({
      id: 'lane-a',
      slug: 'lane-a',
      name: 'Shared Title',
      currentChatId: 'chat-a',
      currentSessionId: 'chat-a',
      memberships: []
    })
    const laneB = makeLane({
      id: 'lane-b',
      slug: 'lane-b',
      name: 'Shared Title',
      currentChatId: 'chat-b',
      currentSessionId: 'chat-b',
      memberships: []
    })
    const wA = makeWorker('d-a', { state: 'needs-you', worktreeId: 'same-wt' })
    const wB = makeWorker('d-b', { state: 'running', worktreeId: 'same-wt' })
    const wFailed = makeWorker('d-failed', {
      state: 'failed',
      settledAt: 200,
      worktreeId: 'same-wt'
    })
    const wCrossChat = makeWorker('d-item-lane-a', { state: 'running', worktreeId: 'same-wt' })

    const chatA = makeChat('chat-a', { title: 'Shared Title', running: [wA], finished: [wFailed] })
    const chatB = makeChat('chat-b', { title: 'Shared Title', running: [wB, wCrossChat] })
    const itemA = makeTestBotItem(1, {
      lane: { id: 'lane-a', slug: 'lane-a', name: 'Shared Title', state: 'active' },
      links: [dispatchLink('d-item-lane-a')]
    })

    const summaryA = laneWorkersByAffiliation(laneA, [chatA, chatB], [itemA])
    expect(summaryA.running.map((w) => w.dispatchId)).toEqual(['d-a', 'd-item-lane-a'])
    expect(summaryA.finished.map((w) => w.dispatchId)).toEqual(['d-failed'])
    expect(summaryA.needsYouWorkerCount).toBe(1)
    expect(summaryA.failedWorkerCount).toBe(1)
    expect(summaryA.hasAlert).toBe(true)

    const summaryB = laneWorkersByAffiliation(laneB, [chatA, chatB], [itemA])
    // laneB sees only its own un-reassigned worker, never laneA's d-a or itemA's reassigned worker.
    expect(summaryB.running.map((w) => w.dispatchId)).toEqual(['d-b'])
    expect(summaryB.hasAlert).toBe(false)
  })

  it('prioritizes item status badges as needs_you > working > waiting > planned', () => {
    const lane = makeLane({ id: 'lane-1' })
    const items = [
      makeTestBotItem(1, {
        status: 'planned',
        lane: { id: 'lane-1', slug: 'tools', name: 'Tools', state: 'active' }
      }),
      makeTestBotItem(2, {
        status: 'waiting',
        lane: { id: 'lane-1', slug: 'tools', name: 'Tools', state: 'active' }
      }),
      makeTestBotItem(3, {
        status: 'working',
        lane: { id: 'lane-1', slug: 'tools', name: 'Tools', state: 'active' }
      }),
      makeTestBotItem(4, {
        status: 'needs_you',
        lane: { id: 'lane-1', slug: 'tools', name: 'Tools', state: 'active' }
      }),
      makeTestBotItem(5, {
        status: 'done',
        lane: { id: 'lane-1', slug: 'tools', name: 'Tools', state: 'active' }
      })
    ]
    expect(summarizeLaneItemStatus(items, lane)).toMatchObject({
      priorityStatus: 'needs_you',
      openCount: 4,
      needsYouCount: 1
    })
    expect(summarizeLaneItemStatus(items.slice(0, 3), lane).priorityStatus).toBe('working')
    expect(summarizeLaneItemStatus(items.slice(0, 2), lane).priorityStatus).toBe('waiting')
    expect(summarizeLaneItemStatus(items.slice(0, 1), lane).priorityStatus).toBe('planned')
  })

  it('suggests valid kebab-case slugs including non-ASCII titles and reserved home', () => {
    expect(suggestBotLaneSlug('DemoApp UE 编排')).toBe('demoapp-ue')
    expect(suggestBotLaneSlug('中文专题聊天', 'abc12345-xyz')).toBe('lane-abc12345')
    expect(suggestBotLaneSlug('Home', 'h1')).toBe('lane-h1')
  })
})
