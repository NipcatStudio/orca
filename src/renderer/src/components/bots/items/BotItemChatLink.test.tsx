// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '../../../../../shared/bot-types'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'

const { openBotSession } = vi.hoisted(() => ({ openBotSession: vi.fn() }))
vi.mock('../bot-session-open', () => ({ openBotSession }))

const { BotItemChatLink } = await import('./BotItemChatLink')
const { botItemChatTarget } = await import('./bot-item-chat-target')

const BOT: Bot = {
  id: 'bot-1',
  name: 'Reviewer',
  hostId: 'local',
  folder: 'reviewer',
  folderWorkspaceId: 'w1',
  agent: 'codex',
  avatar: null,
  paused: false,
  permissionMode: 'ask',
  notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
  members: [],
  slack: null,
  chatSessionId: 'home-1',
  linear: null,
  github: null,
  createdAt: 1,
  updatedAt: 1
}

afterEach(() => {
  cleanup()
  openBotSession.mockClear()
})

it('opens the item’s chat from the sticky header pill', () => {
  const item = makeTestBotItem(4, { chat: { id: 'side-1', kind: 'chat', title: 'Side chat' } })
  render(
    <BotItemChatLink
      bot={BOT}
      chat={botItemChatTarget(BOT, item)}
      title="Side chat"
      appearance="pill"
    />
  )

  const pill = screen.getByRole('button')
  expect(pill.textContent).toBe('Side chat')
  expect(pill.className).toContain('rounded-full')
  expect(pill.getAttribute('title')).toBeNull()

  fireEvent.click(pill)
  expect(openBotSession).toHaveBeenCalledWith(BOT, 'side-1')
})

it('falls back to Home Chat for a deleted chat and says so on hover', () => {
  const item = makeTestBotItem(5, {
    chat: { id: 'side-gone', kind: 'chat', title: 'Old chat', gone: true }
  })
  render(
    <BotItemChatLink
      bot={BOT}
      chat={botItemChatTarget(BOT, item)}
      title="Home Chat"
      appearance="pill"
    />
  )

  const pill = screen.getByRole('button')
  expect(pill.getAttribute('title')).toBe('Original chat was deleted. Opens Home Chat.')

  fireEvent.click(pill)
  expect(openBotSession).toHaveBeenCalledWith(BOT, 'home-1')
})
