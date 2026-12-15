// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { makeTestBot } from '../../../../../shared/bots/bot.test-fixture'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'
import { TooltipProvider } from '@/components/ui/tooltip'
import { callBotRpc } from '@/lib/bot-hosts'
import { BotLaneDialog } from '../BotLaneDialog'
import { updateBotLaneRpc } from '../use-bot-lanes'
import { BotItemPinnedChatBar } from './BotItemPinnedChatBar'

vi.mock('@/lib/bot-hosts', () => ({ callBotRpc: vi.fn(), botRefKey: () => 'demo' }))
vi.mock('../bot-host-capability', () => ({ botHostTakes: () => true }))
vi.mock('../use-bot-lanes', () => ({ updateBotLaneRpc: vi.fn() }))
vi.mock('./use-bot-item-view', () => ({ rereadBotItemView: vi.fn() }))
vi.mock('../bot-session-open', () => ({}))
vi.mock('./BotItemPinnedPageChip', () => ({}))
vi.mock('../bot-presentation', () => ({ botErrorMessage: String, botAgentLabel: String }))
vi.mock('@/lib/bot-channel-state', () => ({
  useBotChannelCatalog: () => ({
    status: 'ready',
    channels: [
      { source: 'forum', displayName: 'Forum Channel', capabilities: { itemTopics: true } },
      { source: 'chat', displayName: 'Chat Channel', capabilities: { itemTopics: false } }
    ]
  })
}))

afterEach(cleanup)
const bot = makeTestBot({ id: 'bot-a', localChannels: { forum: { enabled: true }, chat: {} } })
const lane = {
  id: 'review',
  name: 'Review',
  purpose: 'Review work',
  slug: 'review',
  botId: bot.id,
  homeOf: 'owner',
  state: 'active',
  currentChatId: null,
  currentSessionId: null,
  version: 1,
  createdAt: 1,
  updatedAt: 1,
  charterRevision: 1,
  sortOrder: 0,
  externalSyncDefault: true
} as const

it('uses the live lane default, filters channels, and saves an override against the displayed version', async () => {
  const item = makeTestBotItem(1, { lane: { ...lane, externalSyncDefault: false } })
  const bar = (enabled: boolean) => (
    <BotItemPinnedChatBar
      bot={{ ...bot, localChannels: { forum: { enabled }, chat: {} } }}
      lanes={[lane]}
      item={item}
      hasChat={false}
      chat={{ sessionId: null, isHome: false, gone: false }}
      title=""
      fieldLabel=""
      deleted={false}
    />
  )
  const view = render(bar(false))
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(bar(true))
  fireEvent.keyDown(screen.getByRole('button', { name: 'Sync: Lane on' }), { key: 'Enter' })
  const choices = await screen.findAllByRole('menuitemradio')
  expect(choices.map((option) => option.getAttribute('aria-checked'))).toEqual([
    'false',
    'true',
    'false'
  ])
  expect(choices[0]?.textContent).toContain('Forum Channel')
  expect(choices[0]?.textContent).not.toContain('Chat Channel')
  fireEvent.click(choices[2]!)
  await waitFor(() =>
    expect(callBotRpc).toHaveBeenCalledWith(expect.anything(), 'bots.items.owner.externalSync', {
      botId: bot.id,
      item: item.uid,
      expectedVersion: 1,
      externalSync: 'off'
    })
  )
})

it('can explicitly clear a saved lane default', async () => {
  render(
    <TooltipProvider>
      <BotLaneDialog bot={bot} mode={{ kind: 'edit', lane }} onClose={() => {}} />
    </TooltipProvider>
  )
  const box = screen.getByRole('checkbox', { name: /Forum Channel/ })
  expect(box.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(box)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() =>
    expect(updateBotLaneRpc).toHaveBeenCalledWith(
      bot,
      'review',
      expect.objectContaining({ externalSyncDefault: false })
    )
  )
})
