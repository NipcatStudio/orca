// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '../../../../../shared/bot-types'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'

const { openBotSession, openBotLane } = vi.hoisted(() => ({
  openBotSession: vi.fn(),
  openBotLane: vi.fn()
}))
vi.mock('../bot-session-open', () => ({ openBotSession, openBotLane }))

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
  openBotLane.mockClear()
})

it('opens the item’s chat from the pinned bar pill with full title tooltip and truncation', () => {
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
  expect(pill.classList.contains('w-fit')).toBe(true)
  expect(pill.classList.contains('flex-1')).toBe(false)
  expect(pill.querySelector('.truncate')?.textContent).toBe('Side chat')
  expect(pill.getAttribute('title')).toBe('Side chat')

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

it('disables a deleted chat when no fallback session exists and shows a clear reason', () => {
  const botWithoutHome = { ...BOT, chatSessionId: null }
  const item = makeTestBotItem(8, {
    chat: { id: 'side-gone', kind: 'chat', title: 'Old chat', gone: true }
  })
  render(
    <BotItemChatLink
      bot={botWithoutHome}
      chat={botItemChatTarget(botWithoutHome, item)}
      title="Old chat"
      appearance="pill"
    />
  )

  const pill = screen.getByRole('button')
  expect(pill.hasAttribute('disabled')).toBe(true)
  expect(pill.getAttribute('title')).toBe('Original chat was deleted.')

  fireEvent.click(pill)
  expect(openBotSession).not.toHaveBeenCalled()
})

it('opens an active lane via openBotLane and offers a history button to the original chat after reset', () => {
  const item = makeTestBotItem(6, {
    chat: { id: 'chat-gen1', kind: 'chat', title: 'Gen 1' },
    lane: { id: 'lane-tools', slug: 'tools', name: 'Orca tools', state: 'active' }
  })
  const target = botItemChatTarget(BOT, item, [
    {
      id: 'lane-tools',
      botId: 'bot-1',
      homeOf: 'owner',
      slug: 'tools',
      name: 'Orca tools',
      purpose: 'Tools',
      charterRevision: 1,
      currentChatId: 'chat-gen2',
      currentSessionId: 'chat-gen2',
      state: 'active',
      sortOrder: 1,
      version: 2,
      createdAt: 1,
      updatedAt: 2
    }
  ])
  render(<BotItemChatLink bot={BOT} chat={target} title="Orca tools" appearance="pill" />)

  const laneButton = screen.getByRole('button', { name: 'Orca tools' })
  expect(laneButton.getAttribute('title')).toBe('Orca tools')
  fireEvent.click(laneButton)
  expect(openBotLane).toHaveBeenCalledWith(BOT, 'lane-tools')
  expect(openBotSession).not.toHaveBeenCalled()

  const originalButton = screen.getByRole('button', { name: 'View original chat' })
  expect(originalButton.getAttribute('title')).toBe('View original chat: Gen 1')
  fireEvent.click(originalButton)
  expect(openBotSession).toHaveBeenCalledWith(BOT, 'chat-gen1')
})

it('falls back to Home Chat for an archived lane with a clear tooltip', () => {
  const item = makeTestBotItem(7, {
    chat: { id: 'chat-gen1', kind: 'chat', title: 'Gen 1' },
    lane: { id: 'lane-tools', slug: 'tools', name: 'Orca tools', state: 'archived' }
  })
  render(
    <BotItemChatLink
      bot={BOT}
      chat={botItemChatTarget(BOT, item)}
      title="Orca tools"
      appearance="pill"
    />
  )

  const laneButton = screen.getByRole('button', { name: 'Orca tools' })
  expect(laneButton.getAttribute('title')).toBe('Original lane was archived. Opens Home Chat.')
  fireEvent.click(laneButton)
  expect(openBotSession).toHaveBeenCalledWith(BOT, 'home-1')
})

it('disables an archived lane without fallback while still allowing jump to original chat', () => {
  const botWithoutHome = { ...BOT, chatSessionId: null }
  const item = makeTestBotItem(9, {
    chat: { id: 'chat-gen1', kind: 'chat', title: 'Gen 1' },
    lane: { id: 'lane-tools', slug: 'tools', name: 'Orca tools', state: 'archived' }
  })
  render(
    <BotItemChatLink
      bot={botWithoutHome}
      chat={botItemChatTarget(botWithoutHome, item)}
      title="Orca tools"
      appearance="pill"
    />
  )

  const laneButton = screen.getByRole('button', { name: 'Orca tools' })
  expect(laneButton.hasAttribute('disabled')).toBe(true)
  expect(laneButton.getAttribute('title')).toBe('Original lane was archived.')

  const originalButton = screen.getByRole('button', { name: 'View original chat' })
  fireEvent.click(originalButton)
  expect(openBotSession).toHaveBeenCalledWith(botWithoutHome, 'chat-gen1')
})
