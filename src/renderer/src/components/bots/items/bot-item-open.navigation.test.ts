// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BotRef } from '@/lib/bot-hosts'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { useAppStore } from '@/store'
import { makeFolderWorkspace } from '@/store/folder-workspaces/folder-workspace.test-fixture'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { setWorktreeNavActivator } from '@/store/slices/ui/workspace-navigation-history'
import { hasPendingBotItemOpenRequest, openBotItem, useBotItemOpenRequest } from './bot-item-open'

const { activateWorkspace } = vi.hoisted(() => ({ activateWorkspace: vi.fn() }))

vi.mock('@/lib/workspace/activation/worktree-activation', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, activateAndRevealWorkspaceWithOutcome: activateWorkspace }
})

const BOT: BotRef = { id: 'bot-a', hostId: 'local' }
const OTHER: BotRef = { id: 'bot-b', hostId: 'local' }
const HOME = 'folder:fw-home'
const WORKER = 'folder:fw-worker'
const initial = useAppStore.getState()

function mountPanel(bot: BotRef = BOT) {
  const opened: string[] = []
  const { unmount } = renderHook(() => useBotItemOpenRequest(bot, (uid) => opened.push(uid)))
  return { opened, unmount }
}

beforeEach(() => {
  vi.clearAllMocks()
  activateWorkspace.mockImplementation(
    (workspaceId: string, options?: { executionHostId?: ExecutionHostId }) => {
      useAppStore.setState({
        activeWorktreeId: workspaceId,
        activeWorkspaceExecutionHostId: options?.executionHostId ?? null,
        activeView: 'terminal'
      })
      return { opened: { primaryTabId: null } }
    }
  )
  setWorktreeNavActivator((worktreeId) => {
    useAppStore.setState({
      activeWorktreeId: worktreeId,
      activeWorkspaceExecutionHostId: null,
      activeView: 'terminal'
    })
  })
  useAppStore.setState({
    activeView: 'terminal',
    activeWorktreeId: HOME,
    activeWorkspaceExecutionHostId: null,
    folderWorkspaces: [
      makeFolderWorkspace({ id: 'fw-home', folderPath: '/bots/home' }),
      makeFolderWorkspace({ id: 'fw-worker', folderPath: '/workspaces/worker' })
    ],
    worktreeNavHistory: [],
    worktreeNavHistoryIndex: -1,
    isNavigatingHistory: false
  })
})

afterEach(() => {
  cleanup()
  setWorktreeNavActivator(null)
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
    workspaceId: HOME,
    workspaceExecutionHostId: null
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
  expect(activateWorkspace).toHaveBeenCalledWith(HOME, {})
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

it.each([HOME, 'repo::/project'])(
  'replays %s on its saved host when a local twin is listed first',
  (workspaceId) => {
    const remote: BotRef = { id: 'bot-a', hostId: 'runtime:env-1' }
    useAppStore.setState({
      activeWorktreeId: workspaceId,
      activeWorkspaceExecutionHostId: remote.hostId,
      worktreesByRepo: {
        repo: [
          makeWorktree({ id: 'repo::/project', repoId: 'repo', hostId: 'local' }),
          makeWorktree({ id: 'repo::/project', repoId: 'repo', hostId: remote.hostId })
        ]
      },
      folderWorkspaces: [
        ...useAppStore.getState().folderWorkspaces,
        makeFolderWorkspace({ id: 'fw-home', executionHostId: remote.hostId })
      ]
    })
    openBotItem(remote, 'uid-remote')
    useAppStore.setState({ activeWorktreeId: WORKER, activeWorkspaceExecutionHostId: 'local' })
    useAppStore.getState().recordWorktreeVisit(WORKER)
    useAppStore.getState().goBackWorktree()
    expect(useAppStore.getState().activeWorktreeId).toBe(workspaceId)
    expect(useAppStore.getState().activeWorkspaceExecutionHostId).toBe('runtime:env-1')
    expect(mountPanel(remote).opened).toEqual(['uid-remote'])
  }
)

it('keeps only the newest bot ask, so an old ask for another bot never opens later', () => {
  const panel = mountPanel()
  act(() => openBotItem(BOT, 'uid-A'))
  expect(panel.opened).toEqual(['uid-A'])

  act(() => openBotItem(OTHER, 'uid-X'))
  expect(hasPendingBotItemOpenRequest(BOT)).toBe(false)
  expect(hasPendingBotItemOpenRequest(OTHER)).toBe(true)

  const other = mountPanel(OTHER)
  expect(other.opened).toEqual(['uid-X'])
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

it('restores the terminal view when Back returns to an item from a page view', () => {
  const panel = mountPanel()
  useAppStore.getState().recordWorktreeVisit(HOME)
  act(() => openBotItem(BOT, 'uid-A'))
  act(() => {
    useAppStore.setState({ activeView: 'skills' })
    useAppStore.getState().recordViewVisit('skills')
  })
  expect(useAppStore.getState().activeView).toBe('skills')

  act(() => useAppStore.getState().goBackWorktree())
  expect(useAppStore.getState().worktreeNavHistoryIndex).toBe(1)
  expect(useAppStore.getState().activeView).toBe('terminal')
  expect(panel.opened).toEqual(['uid-A', 'uid-A'])
})

it('skips an item whose saved workspace is gone instead of consuming it', () => {
  const panel = mountPanel()
  useAppStore
    .getState()
    .recordViewVisit({ kind: 'bot-item', botId: 'bot-a', hostId: 'local', itemUid: 'uid-old' })
  act(() => openBotItem(BOT, 'uid-A'))
  panel.unmount()
  act(() => {
    useAppStore.setState({ activeWorktreeId: WORKER })
    useAppStore.getState().recordWorktreeVisit(WORKER)
  })
  act(() => {
    useAppStore.setState({ folderWorkspaces: [] })
    useAppStore.getState().goBackWorktree()
  })
  expect(useAppStore.getState().worktreeNavHistoryIndex).toBe(0)
  expect(activateWorkspace).not.toHaveBeenCalled()
  const remounted = mountPanel()
  expect(remounted.opened).toEqual(['uid-old'])
})

it('drops an unconsumed Back ask when Forward returns to the worker', () => {
  const panel = mountPanel()
  useAppStore.getState().recordWorktreeVisit(HOME)
  act(() => openBotItem(BOT, 'uid-A'))
  expect(panel.opened).toEqual(['uid-A'])
  panel.unmount()
  act(() => {
    useAppStore.setState({ activeWorktreeId: WORKER })
    useAppStore.getState().recordWorktreeVisit(WORKER)
  })

  act(() => useAppStore.getState().goBackWorktree())
  expect(useAppStore.getState().worktreeNavHistoryIndex).toBe(1)
  expect(hasPendingBotItemOpenRequest(BOT)).toBe(true)

  act(() => useAppStore.getState().goForwardWorktree())
  expect(useAppStore.getState().worktreeNavHistoryIndex).toBe(2)
  expect(useAppStore.getState().activeWorktreeId).toBe(WORKER)
  expect(hasPendingBotItemOpenRequest(BOT)).toBe(false)

  // A later ordinary switch back to the bot workspace must not reopen the stale ask.
  act(() => useAppStore.setState({ activeWorktreeId: HOME, activeView: 'terminal' }))
  const remounted = mountPanel()
  expect(remounted.opened).toEqual([])
})
