// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { BotRef } from '@/lib/bot-hosts'
import { useAppStore } from '@/store'
import { hasPendingBotItemOpenRequest, openBotItem, useBotItemOpenRequest } from './bot-item-open'

const BOT: BotRef = { id: 'bot-a', hostId: 'local' }
const OTHER: BotRef = { id: 'bot-b', hostId: 'local' }
const HOME = 'folder:fw-home'
const WORKER = 'wt-worker'
const initial = useAppStore.getState()

function mountPanel() {
  const opened: string[] = []
  const { unmount } = renderHook(() => useBotItemOpenRequest(BOT, (uid) => opened.push(uid)))
  return { opened, unmount }
}

beforeEach(() => {
  useAppStore.setState({
    activeView: 'terminal',
    activeWorktreeId: HOME,
    activeWorkspaceExecutionHostId: null,
    worktreeNavHistory: [],
    worktreeNavHistoryIndex: -1,
    isNavigatingHistory: false,
    setActiveView: () => {},
    markWorktreeVisited: () => {},
    revealWorktreeInSidebar: () => {},
    setActiveWorktree: (worktreeId) => {
      useAppStore.setState({ activeWorktreeId: worktreeId })
      return true
    }
  })
})

afterEach(() => {
  cleanup()
  useAppStore.setState(initial)
})

it('returns from a worker to its item on the bot workspace and keeps item steps clean', () => {
  const panel = mountPanel()
  useAppStore.getState().recordWorktreeVisit(HOME)
  act(() => openBotItem(BOT, 'uid-B'))
  act(() => openBotItem(BOT, 'uid-A'))
  expect(panel.opened).toEqual(['uid-B', 'uid-A'])
  expect(useAppStore.getState().worktreeNavHistory[2]).toEqual({
    kind: 'bot-item',
    botId: 'bot-a',
    hostId: 'local',
    itemUid: 'uid-A',
    workspaceId: HOME
  })

  // Clicking a worker opens its workspace and unmounts the bot panel.
  panel.unmount()
  act(() => {
    useAppStore.setState({ activeWorktreeId: WORKER })
    useAppStore.getState().recordWorktreeVisit(WORKER)
  })
  expect(useAppStore.getState().worktreeNavHistoryIndex).toBe(3)

  act(() => useAppStore.getState().goBackWorktree())
  expect(useAppStore.getState().worktreeNavHistoryIndex).toBe(2)
  expect(useAppStore.getState().activeWorktreeId).toBe(HOME)
  expect(hasPendingBotItemOpenRequest(BOT)).toBe(true)

  // The panel remounts on the bot's workspace and takes the ask for A, not a stale one.
  const remounted = mountPanel()
  expect(remounted.opened).toEqual(['uid-A'])
  expect(hasPendingBotItemOpenRequest(BOT)).toBe(false)

  // Opening B from A and going Back lands on A, never on the older B entry.
  act(() => openBotItem(BOT, 'uid-B'))
  expect(remounted.opened).toEqual(['uid-A', 'uid-B'])
  act(() => useAppStore.getState().goBackWorktree())
  expect(useAppStore.getState().worktreeNavHistoryIndex).toBe(2)
  expect(remounted.opened).toEqual(['uid-A', 'uid-B', 'uid-A'])
  expect(hasPendingBotItemOpenRequest(BOT)).toBe(false)
})

it('keeps only the newest bot ask, so an old ask for another bot never opens later', () => {
  const panel = mountPanel()
  act(() => openBotItem(BOT, 'uid-A'))
  expect(panel.opened).toEqual(['uid-A'])

  act(() => openBotItem(OTHER, 'uid-X'))
  expect(hasPendingBotItemOpenRequest(BOT)).toBe(false)
  expect(hasPendingBotItemOpenRequest(OTHER)).toBe(true)

  const otherOpened: string[] = []
  renderHook(() => useBotItemOpenRequest(OTHER, (uid) => otherOpened.push(uid)))
  expect(otherOpened).toEqual(['uid-X'])
  expect(hasPendingBotItemOpenRequest(OTHER)).toBe(false)
})

it('replays the same open item when the worker shares its workspace', () => {
  const panel = mountPanel()
  useAppStore.getState().recordWorktreeVisit(HOME)
  act(() => openBotItem(BOT, 'uid-A'))
  expect(panel.opened).toEqual(['uid-A'])
  // The worker opened in the same workspace appends it again after the item page.
  act(() => useAppStore.getState().recordWorktreeVisit(HOME))
  expect(useAppStore.getState().worktreeNavHistoryIndex).toBe(2)

  act(() => useAppStore.getState().goBackWorktree())
  expect(useAppStore.getState().worktreeNavHistoryIndex).toBe(1)
  expect(useAppStore.getState().activeWorktreeId).toBe(HOME)
  expect(panel.opened).toEqual(['uid-A', 'uid-A'])
  expect(hasPendingBotItemOpenRequest(BOT)).toBe(false)
})
