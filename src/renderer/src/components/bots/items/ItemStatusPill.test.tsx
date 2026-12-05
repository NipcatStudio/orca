// @vitest-environment happy-dom

import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '../../../../../shared/bot-types'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'
import type { BotItemStatus } from '../../../../../shared/bots/bot-items'

const { openBotItem, storeItems, storeDispatchId } = vi.hoisted(() => ({
  openBotItem: vi.fn(),
  storeItems: { current: [] as ReturnType<typeof makeTestBotItem>[] },
  storeDispatchId: { current: null as string | null }
}))
vi.mock('./bot-item-open', () => ({ openBotItem }))
vi.mock('./use-bot-items', () => ({
  useBotItems: () => ({ read: { items: storeItems.current } })
}))
vi.mock('@/store', () => ({
  useAppStore: (selector: (state: unknown) => unknown) => selector({})
}))
vi.mock('@/runtime/agent-orchestration/visible-agent-orchestration', () => ({
  selectVisibleAgentOrchestration: () =>
    storeDispatchId.current
      ? { 'agent-session:sess-1': { dispatchId: storeDispatchId.current } }
      : {}
}))

const { ItemStatusPill, itemStatusPillTone, useSessionBotItems } = await import('./ItemStatusPill')

const BOT = { id: 'bot-a', hostId: 'local' } as const

afterEach(() => {
  cleanup()
  openBotItem.mockClear()
})

it('opens the one item a chat belongs to on a click', () => {
  const item = makeTestBotItem(7, { status: 'needs_you', title: 'Check the release' })
  render(<ItemStatusPill bot={BOT} items={[item]} />)

  const pill = screen.getByRole('button')
  expect(pill.textContent).toBe('#7 Check the release')
  expect(pill.getAttribute('title')).toBe('Check the release')
  // One item: no list to expand into.
  expect(pill.getAttribute('aria-expanded')).toBeNull()

  fireEvent.click(pill)
  expect(openBotItem).toHaveBeenCalledWith(BOT, item.uid)
  expect(screen.queryAllByRole('button')).toHaveLength(1)
})

it('expands several items into a list below the pill and opens the one clicked', () => {
  const oldest = makeTestBotItem(2, { status: 'working', title: 'Write the note' })
  const newest = makeTestBotItem(3, { status: 'needs_you', title: 'Answer the question' })
  render(<ItemStatusPill bot={BOT} items={[oldest, newest]} />)

  const pill = screen.getByRole('button')
  // The pill names what wants the owner first, and counts the rest.
  expect(pill.textContent).toBe('#3 Answer the question+1')
  expect(pill.getAttribute('aria-expanded')).toBe('false')

  fireEvent.click(pill)
  expect(pill.getAttribute('aria-expanded')).toBe('true')
  const list = document.getElementById(pill.getAttribute('aria-controls') ?? '')
  expect(list?.tagName).toBe('UL')
  // Why: the pane's top bar keeps its height, so the list must hang below it, never push it up.
  expect(list?.className).toContain('absolute')
  expect(list?.className).toContain('top-full')
  expect(list?.className).toContain('mt-1')
  expect(list?.className).not.toContain('flex-col-reverse')

  const rows = screen.getAllByRole('button')
  expect(rows).toHaveLength(3)
  fireEvent.click(rows[1])
  expect(openBotItem).toHaveBeenCalledWith(BOT, oldest.uid)
  // Opening one closes the list.
  expect(screen.getAllByRole('button')).toHaveLength(1)
})

it('draws each status in its own tone, from the shared status tokens', () => {
  const tones: readonly (readonly [BotItemStatus, string])[] = [
    ['needs_you', 'agent-question'],
    ['working', 'agent-working'],
    ['waiting', 'muted'],
    ['planned', 'border-dashed'],
    ['done', 'status-success'],
    ['canceled', 'muted']
  ]
  for (const [status, token] of tones) {
    expect(itemStatusPillTone(status)).toContain(token)
  }
})

it('renders nothing for a chat no item is about', () => {
  const { container } = render(<ItemStatusPill bot={BOT} items={[]} />)
  expect(container.firstChild).toBeNull()
})

it('aggregates lane items on active lane sessions and restricts retired sessions to provenance', () => {
  const gen1Item = makeTestBotItem(10, {
    chat: { id: 'chat-gen1', kind: 'chat', title: 'Gen 1' },
    lane: { id: 'lane-tools', slug: 'tools', name: 'Tools', state: 'active' }
  })
  const gen2Item = makeTestBotItem(11, {
    chat: { id: 'chat-gen2', kind: 'chat', title: 'Gen 2' },
    lane: { id: 'lane-tools', slug: 'tools', name: 'Tools', state: 'active' }
  })
  storeItems.current = [gen1Item, gen2Item]
  storeDispatchId.current = null
  const bot = { id: 'bot-a', hostId: 'local' } as unknown as Bot

  const active = renderHook(() =>
    useSessionBotItems(bot, 'chat-gen2', { id: 'lane-tools', status: 'current' })
  )
  expect(active.result.current.map((item) => item.number)).toEqual([10, 11])

  const retired = renderHook(() =>
    useSessionBotItems(bot, 'chat-gen1', { id: 'lane-tools', status: 'retired' })
  )
  expect(retired.result.current.map((item) => item.number)).toEqual([10])
})
