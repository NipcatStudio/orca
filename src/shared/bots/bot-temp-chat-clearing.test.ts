import { expect, it } from 'vitest'
import type { BotChatTreeChat } from './chat-tree/bot-chat-tree'
import { orderChatsTab } from './chat-tree/bot-chat-tree-view'
import type { BotLaneView } from './bot-lanes'
import { clearableBotTempChats } from './bot-temp-chat-clearing'

function lane(overrides: Partial<BotLaneView>): BotLaneView {
  return {
    id: 'lane-tools',
    botId: 'bot-1',
    homeOf: 'owner',
    slug: 'tools',
    name: 'Tools',
    purpose: 'Tools',
    charterRevision: 1,
    currentChatId: 'tools-now',
    currentSessionId: 'tools-now',
    state: 'active',
    sortOrder: 10,
    version: 1,
    createdAt: 1,
    updatedAt: 1,
    memberships: [
      { laneId: 'lane-tools', chatId: 'tools-old', generation: 1, status: 'retired', startedAt: 1 },
      { laneId: 'lane-tools', chatId: 'tools-now', generation: 2, status: 'current', startedAt: 2 }
    ],
    ...overrides
  }
}

function chat(chatId: string, overrides: Partial<BotChatTreeChat> = {}): BotChatTreeChat {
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

const LANES = [
  lane({}),
  lane({ id: 'lane-home', slug: 'home', name: 'Home', currentChatId: 'home', memberships: [] })
]

it('clears only settled temp chats, never Home, a lane chat, or live work', () => {
  const chats = [
    chat('home', { origin: 'home' }),
    chat('tools-now'),
    chat('tools-old', { closed: true }),
    chat('replying', { live: 'replying' }),
    chat('asking', { live: 'needs-you' }),
    chat('running', {
      runningTotal: 1,
      running: [{ key: 'w', title: 'w', state: 'running', startedAt: 1 }]
    }),
    chat('unread', { unread: true }),
    chat('teammate', { person: { accountId: 'a', name: 'Ann' } }),
    chat('run', { run: { automationId: 'a', runId: 'r' } }),
    chat('idle'),
    chat('closed', { closed: true })
  ]

  expect(clearableBotTempChats(chats, LANES).map((entry) => entry.chatId)).toEqual([
    'idle',
    'closed'
  ])
  // Lanes not read yet: Home still stays.
  expect(clearableBotTempChats(chats, []).map((entry) => entry.chatId)).not.toContain('home')
})

it('pins the live Home Chat first, ahead of busier and newer chats', () => {
  const ordered = orderChatsTab([
    chat('newer', { lastActiveAt: 900 }),
    chat('busy', { live: 'replying', lastActiveAt: 500 }),
    chat('home', { origin: 'home', lastActiveAt: 1 }),
    chat('old-home', { origin: 'home', closed: true, lastActiveAt: 2 })
  ])
  expect(ordered.map((entry) => entry.chatId)).toEqual(['home', 'busy', 'newer', 'old-home'])
})
