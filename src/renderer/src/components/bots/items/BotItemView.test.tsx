// @vitest-environment happy-dom

import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { Bot } from '#shared/bot-types'
import { makeTestBotItem } from '#shared/bots/items/bot-item.test-fixture'
import type { BotItem } from '#shared/bots/items/bot-items'
import type { BotLaneView } from '#shared/bots/bot-lanes'
import type { BotItemViewRead } from './use-bot-item-view'

const { openBotSession, openBotLane, storeLanes } = vi.hoisted(() => {
  const lanes: BotLaneView[] = []
  return {
    openBotSession: vi.fn(),
    openBotLane: vi.fn(),
    storeLanes: { current: lanes }
  }
})

vi.mock('../chats/bot-session-open', () => ({ openBotSession, openBotLane }))
vi.mock('../use-bot-lanes', () => ({
  useBotLanes: () => ({ lanes: storeLanes.current })
}))
vi.mock('@/store', () => ({
  useAppStore: Object.assign((selector: (state: unknown) => unknown) => selector({}), {
    subscribe: () => () => {},
    getState: () => ({})
  })
}))
vi.mock('@/lib/focused-chat-workers', () => ({ selectFocusedTab: () => null }))
vi.mock('../groups/BotGroupTranscriptOwner', () => ({
  useBotGroupFileContexts: () => new Map()
}))
vi.mock('./links/bot-item-link-context', () => ({
  useBotItemViewFileContext: () => null,
  useBotItemWebLinkSource: () => null
}))
vi.mock('../../native-chat/links/actions/use-native-chat-link-actions', () => ({
  useNativeChatLinkActions: () => ({
    onLinkClick: vi.fn(),
    linkActionRequest: null,
    closeLinkActions: vi.fn()
  })
}))
vi.mock('../../native-chat/links/previews/native-chat-link-peek-context', () => ({
  NativeChatLinkPeekProvider: ({ children }: { children: ReactNode }) => <>{children}</>
}))
vi.mock('@/components/link-actions/LinkActionPopover', () => ({
  LinkActionPopover: () => null
}))
vi.mock('../../native-chat/attachments/intake/NativeChatPaneFileDropSurface', () => ({
  NativeChatPaneFileDropSurface: ({
    children,
    className
  }: {
    children: ReactNode
    className?: string
  }) => <div className={className}>{children}</div>
}))
vi.mock('../../native-chat/media/text/NativeChatTextAttachments', () => ({
  NativeChatTextAttachmentScope: ({ children }: { children: ReactNode }) => <>{children}</>
}))
vi.mock('../../native-chat/selection-quotes/NativeChatSelectionQuote', () => ({
  NativeChatSelectionQuote: () => null
}))
vi.mock('../../native-chat/viewport/scroll/NativeChatJumpToLatest', () => ({
  NativeChatJumpToLatest: () => null
}))
vi.mock('../chats/use-bot-transcript-follow', () => ({
  useBotTranscriptFollow: () => ({
    scrollRef: { current: null },
    contentRef: { current: null },
    scrollerProps: { role: 'region' },
    showJump: false,
    jumpToLatest: vi.fn(),
    leaveEnd: vi.fn(),
    scrollToTop: vi.fn(),
    scrollMessageToTop: vi.fn()
  })
}))
vi.mock('./activity/BotItemActivityList', () => ({
  BotItemActivityList: () => <div data-testid="activity-list" />
}))
vi.mock('./comments/BotItemCommentBox', () => ({
  BotItemCommentBox: () => <div data-testid="comment-box" />
}))
vi.mock('./assignee/BotItemAssigneeMenu', () => ({
  BotItemAssigneeRow: () => (
    <>
      <dt>Assignee</dt>
      <dd>Reviewer</dd>
    </>
  ),
  BotItemBotNamesContext: ({ children }: { children: ReactNode }) => <>{children}</>,
  useBotItemHostOwnership: (bot: Bot) => ({ botNames: new Map(), owningBot: bot }),
  useFollowReassignedItem: () => {}
}))
vi.mock('./links/BotItemLinkChips', () => ({ BotItemLinkChips: () => null }))
vi.mock('./status/BotItemStatusNoteDialog', () => ({
  useBotItemStatusNotes: () => ({ move: vi.fn(), dialog: null })
}))
vi.mock('./status/BotItemSnooze', () => ({
  BotItemSnoozeMenuItems: () => null,
  useBotItemSnoozing: () => ({ snooze: vi.fn(), dialog: null })
}))
vi.mock('./questions/use-bot-item-question-steps', () => ({
  useBotItemQuestionSteps: () => ({
    steps: [],
    sent: false,
    quick: vi.fn(),
    fromBox: vi.fn(),
    answerNone: vi.fn(),
    answerWaiting: vi.fn(),
    waitingLine: null,
    replyMark: null
  })
}))
vi.mock('./comments/use-bot-item-pending-comments', () => ({
  useBotItemPendingComments: () => ({ shown: [], send: vi.fn() })
}))
vi.mock('./comments/bot-item-comment-reveal', () => ({
  revealBotItemComment: vi.fn(),
  useScrollToInitialBotItemQuestion: () => {},
  useBotItemQuestionReveal: () => ({ show: vi.fn(), held: vi.fn() })
}))
vi.mock('./list/use-bot-items', () => ({
  setBotItemsStatus: vi.fn().mockResolvedValue(undefined)
}))

const { BotItemBody } = await import('./BotItemView')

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

function makeView(item: BotItem): BotItemViewRead {
  return {
    item,
    events: [],
    eventsRead: true,
    refreshed: true,
    hasEarlier: false,
    failed: false,
    deleted: false,
    loadEarlier: vi.fn(),
    retry: vi.fn()
  }
}

function renderBody(bot: Bot, item: BotItem) {
  return render(
    <TooltipProvider>
      <BotItemBody bot={bot} view={makeView(item)} item={item} />
    </TooltipProvider>
  )
}

function requireElement(parent: ParentNode, selector: string): HTMLElement {
  const element = parent.querySelector<HTMLElement>(selector)
  if (!element) {
    throw new Error(`Missing element ${selector}`)
  }
  return element
}

afterEach(() => {
  cleanup()
  openBotSession.mockClear()
  openBotLane.mockClear()
  storeLanes.current = []
})

it('pins the linked chat bar outside the scroll container and removes duplicate in-scroll links', () => {
  const item = makeTestBotItem(33, {
    title: 'Pin linked chat entry',
    chat: { id: 'side-33', kind: 'chat', title: 'Godot repo analysis chat', wasHome: false }
  })

  const { container } = renderBody(BOT, item)

  const pinnedBar = requireElement(container, '[data-bot-item-pinned-chat-bar]')
  const scroller = requireElement(container, '[data-bot-item-scroller]')
  expect(pinnedBar).not.toBeNull()
  expect(scroller).not.toBeNull()
  expect(pinnedBar.className).toContain('shrink-0')
  expect(scroller.contains(pinnedBar)).toBe(false)
  expect(
    pinnedBar.compareDocumentPosition(scroller) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()

  // The tall title header scrolls inside the activity scroller rather than remaining sticky.
  const heading = screen.getByRole('heading', { level: 2 })
  expect(scroller.contains(heading)).toBe(true)
  expect(heading.closest('div')?.parentElement?.className).not.toContain('sticky')

  // Clicking the pinned chat link opens the originating session directly.
  const chatButton = screen.getByRole('button', { name: 'Item 33 · Godot repo analysis chat' })
  expect(chatButton.getAttribute('title')).toBe('Godot repo analysis chat')
  fireEvent.click(chatButton)
  expect(openBotSession).toHaveBeenCalledWith(BOT, 'side-33')

  // No duplicate chat row or chat button remains inside the scrollable body.
  expect(scroller.querySelector('dt')?.textContent).toBe('Assignee')
  expect(scroller.querySelectorAll('button[title="Godot repo analysis chat"]')).toHaveLength(0)
})

it('opens an active lane and lets diverged lane items jump directly to the original chat', () => {
  storeLanes.current = [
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
  ]
  const item = makeTestBotItem(34, {
    title: 'Reset context lane item',
    chat: { id: 'chat-gen1', kind: 'chat', title: 'Gen 1 discussion' },
    lane: { id: 'lane-tools', slug: 'tools', name: 'Orca tools', state: 'active' }
  })

  const { container } = renderBody(BOT, item)
  const pinnedBar = requireElement(container, '[data-bot-item-pinned-chat-bar]')
  const scroller = requireElement(container, '[data-bot-item-scroller]')
  expect(scroller.contains(pinnedBar)).toBe(false)
  expect(pinnedBar.textContent).toContain('Lane')

  fireEvent.click(screen.getByRole('button', { name: 'Item 34 · Orca tools' }))
  expect(openBotLane).toHaveBeenCalledWith(BOT, 'lane-tools')
  expect(openBotSession).not.toHaveBeenCalled()

  const original = requireElement(pinnedBar, '[data-original-chat-link]')
  expect(original).not.toBeNull()
  fireEvent.click(original)
  expect(openBotSession).toHaveBeenCalledWith(BOT, 'chat-gen1')
})

it('shows disabled state with reason for a gone chat without fallback and opens Home Chat when available', () => {
  const item = makeTestBotItem(35, {
    chat: { id: 'side-gone', kind: 'chat', title: 'Deleted thread', gone: true }
  })

  const botNoHome = { ...BOT, chatSessionId: null }
  const first = renderBody(botNoHome, item)
  const disabledButton = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Item 35 · Deleted thread'
  })
  expect(disabledButton.disabled).toBe(true)
  expect(disabledButton.getAttribute('title')).toBe('Original chat was deleted.')
  fireEvent.click(disabledButton)
  expect(openBotSession).not.toHaveBeenCalled()
  first.unmount()

  renderBody(BOT, item)
  const fallbackButton = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Item 35 · Home Chat'
  })
  expect(fallbackButton.disabled).toBe(false)
  expect(fallbackButton.getAttribute('title')).toBe('Original chat was deleted. Opens Home Chat.')
  fireEvent.click(fallbackButton)
  expect(openBotSession).toHaveBeenCalledWith(BOT, 'home-1')
})

it('omits the pinned chat bar when an item has no linked chat or lane', () => {
  const item = makeTestBotItem(36, {
    chat: { id: '', kind: 'chat', title: null }
  })

  const { container } = renderBody(BOT, item)
  expect(container.querySelector('[data-bot-item-pinned-chat-bar]')).toBeNull()
})
