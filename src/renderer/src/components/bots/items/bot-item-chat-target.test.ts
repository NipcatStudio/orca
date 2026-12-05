import { expect, it } from 'vitest'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'
import type { BotLaneView } from '../../../../../shared/bots/bot-lanes'
import { botItemChatTarget } from './bot-item-chat-target'

const LANE: BotLaneView = {
  id: 'lane-tools',
  botId: 'bot-a',
  homeOf: 'owner',
  slug: 'tools',
  name: 'Orca tools',
  purpose: 'Maintain tools',
  charterRevision: 1,
  currentChatId: 'chat-gen2',
  currentSessionId: 'chat-gen2-live',
  state: 'active',
  sortOrder: 10,
  version: 2,
  createdAt: 1,
  updatedAt: 2
}

it('routes a deleted original chat to Home Chat while preserving live and closed chat targets', () => {
  const live = makeTestBotItem(1, {
    chat: { id: 'side-1', kind: 'chat', title: 'Side chat' }
  })
  expect(botItemChatTarget({ chatSessionId: 'home-1' }, live)).toEqual({
    sessionId: 'side-1',
    isHome: false,
    gone: false
  })

  const deleted = makeTestBotItem(2, {
    chat: { id: 'side-deleted', kind: 'chat', title: 'Old chat', gone: true }
  })
  expect(botItemChatTarget({ chatSessionId: 'home-1' }, deleted)).toEqual({
    sessionId: 'home-1',
    isHome: true,
    gone: true
  })

  expect(botItemChatTarget({ chatSessionId: null }, deleted)).toEqual({
    sessionId: null,
    isHome: false,
    gone: true
  })
})

it('resolves active lane items to current lane session and preserves original chat after reset', () => {
  const item = makeTestBotItem(3, {
    chat: { id: 'chat-gen1', kind: 'chat', title: 'Old gen' },
    lane: { id: 'lane-tools', slug: 'tools', name: 'Orca tools', state: 'active' }
  })
  expect(botItemChatTarget({ chatSessionId: 'home-1' }, item, [LANE])).toEqual({
    sessionId: 'chat-gen2-live',
    isHome: false,
    gone: false,
    lane: {
      id: 'lane-tools',
      slug: 'tools',
      name: 'Orca tools',
      state: 'active',
      currentChatId: 'chat-gen2',
      currentSessionId: 'chat-gen2-live'
    },
    originalChat: {
      sessionId: 'chat-gen1',
      title: 'Old gen',
      isHome: false,
      gone: false
    }
  })

  const sameGen = makeTestBotItem(4, {
    chat: { id: 'chat-gen2', kind: 'chat', title: 'Current gen' },
    lane: { id: 'lane-tools', slug: 'tools', name: 'Orca tools', state: 'active' }
  })
  expect(
    botItemChatTarget({ chatSessionId: 'home-1' }, sameGen, [LANE]).originalChat
  ).toBeUndefined()
})

it('falls back to Home Chat when a lane is archived while keeping original chat link', () => {
  const item = makeTestBotItem(5, {
    chat: { id: 'chat-gen1', kind: 'chat', title: 'Gen 1' },
    lane: { id: 'lane-tools', slug: 'tools', name: 'Orca tools', state: 'archived' }
  })
  expect(
    botItemChatTarget({ chatSessionId: 'home-1' }, item, [{ ...LANE, state: 'archived' }])
  ).toEqual({
    sessionId: 'home-1',
    isHome: true,
    gone: true,
    lane: {
      id: 'lane-tools',
      slug: 'tools',
      name: 'Orca tools',
      state: 'archived',
      currentChatId: 'chat-gen2',
      currentSessionId: 'chat-gen2-live'
    },
    originalChat: {
      sessionId: 'chat-gen1',
      title: 'Gen 1',
      isHome: false,
      gone: false
    }
  })
})
