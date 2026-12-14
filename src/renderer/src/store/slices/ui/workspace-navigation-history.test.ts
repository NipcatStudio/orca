import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type { AppState } from '../../types'
import { makeFolderWorkspace } from '../../folder-workspaces/folder-workspace.test-fixture'
import { setWorktreeNavBotItemActivator } from './workspace-navigation-bot-item'
import type { WorktreeNavHistoryBotItemEntry } from './workspace-navigation-bot-item'
import {
  canGoBackWorktreeHistory,
  canGoForwardWorktreeHistory,
  createWorktreeNavHistorySlice,
  isLiveEntry,
  setWorktreeNavActivator
} from './workspace-navigation-history'
import {
  setWorktreeNavBotLaneActivator,
  suppressWorktreeVisit,
  type WorktreeNavHistoryBotLaneEntry
} from './workspace-navigation-bot-lane'

// Worktree history entries are bare worktree ids; folder workspaces keep their `folder:` key.
const WORKTREE = 'wt-1'
const ITEM: WorktreeNavHistoryBotItemEntry = {
  kind: 'bot-item',
  botId: 'bot-a',
  hostId: 'local',
  itemUid: 'uid-7'
}
const OTHER_ITEM: WorktreeNavHistoryBotItemEntry = {
  ...ITEM,
  itemUid: 'uid-8'
}
const LANE_HOME: WorktreeNavHistoryBotLaneEntry = {
  kind: 'bot-lane',
  hostId: 'local',
  botId: 'bot-a',
  laneId: 'lane-home'
}
const LANE_TOOLS: WorktreeNavHistoryBotLaneEntry = {
  kind: 'bot-lane',
  hostId: 'local',
  botId: 'bot-a',
  laneId: 'lane-tools'
}

function createHistoryStore(): StoreApi<AppState> {
  return createStore<AppState>()((...args) => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a partial store; the test reads only the history slice and the catalog entries it resolves.
    const state = {
      ...createWorktreeNavHistorySlice(...args),
      worktreesByRepo: { 'repo-1': [{ id: WORKTREE, repoId: 'repo-1', path: '/repo' }] },
      folderWorkspaces: [{ id: 'folder-1' }]
    } as unknown as AppState
    return state
  })
}

beforeEach(() => {
  // Every page has somewhere to go; the tests that check the wiring replace these.
  setWorktreeNavActivator(() => {})
  setWorktreeNavBotItemActivator(() => true)
  setWorktreeNavBotLaneActivator(() => {})
})

afterEach(() => {
  setWorktreeNavActivator(null)
  setWorktreeNavBotItemActivator(null)
  setWorktreeNavBotLaneActivator(null)
})

it('steps back from the chat to the item it links and forward to the chat again', () => {
  const store = createHistoryStore()
  const items: string[] = []
  const workspaces: string[] = []
  setWorktreeNavBotItemActivator((entry) => {
    items.push(entry.itemUid)
    return true
  })
  setWorktreeNavActivator((worktreeId) => workspaces.push(worktreeId))

  store.getState().recordWorktreeVisit(WORKTREE)
  store.getState().recordViewVisit(ITEM)
  // The chat link opened the session: the workspace is visited anew after the item.
  store.getState().recordWorktreeVisit(WORKTREE)
  expect(store.getState().worktreeNavHistoryIndex).toBe(2)

  expect(canGoBackWorktreeHistory(store.getState())).toBe(true)
  store.getState().goBackWorktree()
  expect(items).toEqual([ITEM.itemUid])
  expect(store.getState().worktreeNavHistoryIndex).toBe(1)

  expect(canGoForwardWorktreeHistory(store.getState())).toBe(true)
  store.getState().goForwardWorktree()
  expect(workspaces).toEqual([WORKTREE])
  expect(store.getState().worktreeNavHistoryIndex).toBe(2)
})

it('keeps one entry per item, however often it is opened', () => {
  const store = createHistoryStore()
  store.getState().recordWorktreeVisit(WORKTREE)
  store.getState().recordViewVisit(ITEM)
  store.getState().recordViewVisit(ITEM)
  expect(store.getState().worktreeNavHistory).toEqual([WORKTREE, ITEM])
  expect(store.getState().worktreeNavHistoryIndex).toBe(1)

  // Two items in one chat are two pages, so Back steps between them.
  store.getState().recordViewVisit(OTHER_ITEM)
  expect(store.getState().worktreeNavHistory).toEqual([WORKTREE, ITEM, OTHER_ITEM])
})

it('drops the forward entries a new page branches over', () => {
  const store = createHistoryStore()
  store.getState().recordWorktreeVisit(WORKTREE)
  store.getState().recordViewVisit(ITEM)
  store.getState().goBackWorktree()
  store.getState().recordViewVisit(OTHER_ITEM)
  expect(store.getState().worktreeNavHistory).toEqual([WORKTREE, OTHER_ITEM])
  expect(store.getState().worktreeNavHistoryIndex).toBe(1)
})

it('keys the same item apart by its saved workspace and host', () => {
  const store = createHistoryStore()
  store.getState().recordViewVisit(ITEM)
  store.getState().recordViewVisit(OTHER_ITEM)
  const inFolder = { ...OTHER_ITEM, itemUid: ITEM.itemUid, workspaceId: 'folder:folder-1' }
  store.getState().recordViewVisit(inFolder)
  const inFolderOtherHost = { ...inFolder, workspaceExecutionHostId: 'runtime:env-1' as const }
  store.getState().recordViewVisit(inFolderOtherHost)
  expect(store.getState().worktreeNavHistory).toEqual([
    ITEM,
    OTHER_ITEM,
    inFolder,
    inFolderOtherHost
  ])
})

it('checks a saved bot-item workspace is still listed on its saved host', () => {
  const catalog = {
    folderWorkspaces: [makeFolderWorkspace({ id: 'folder-1' })],
    worktreesByRepo: {}
  }
  const live: WorktreeNavHistoryBotItemEntry = {
    ...ITEM,
    workspaceId: 'folder:folder-1',
    workspaceExecutionHostId: 'local'
  }
  expect(isLiveEntry(live, catalog)).toBe(true)
  expect(isLiveEntry({ ...live, workspaceExecutionHostId: 'runtime:env-1' }, catalog)).toBe(false)
  expect(isLiveEntry({ ...live, workspaceId: 'folder:gone' }, catalog)).toBe(false)
  expect(isLiveEntry(ITEM, { folderWorkspaces: [], worktreesByRepo: {} })).toBe(true)
})

it('keeps the index when the bot item activator refuses its workspace', () => {
  setWorktreeNavBotItemActivator(() => false)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = createHistoryStore()
  store.getState().recordViewVisit(ITEM)
  store.getState().recordWorktreeVisit(WORKTREE)
  store.getState().goBackWorktree()
  expect(store.getState().worktreeNavHistoryIndex).toBe(1)
  expect(warn).toHaveBeenCalledOnce()
  warn.mockRestore()
})

it('counts an item page as live without a listed workspace behind it', () => {
  const store = createHistoryStore()
  store.getState().recordViewVisit(ITEM)
  // Nothing lists the item's workspace: its page still may be reopened.
  expect(store.getState().worktreeNavHistory).toEqual([ITEM])
  expect(canGoBackWorktreeHistory(store.getState())).toBe(false)
  expect(canGoForwardWorktreeHistory(store.getState())).toBe(false)
})

it('stays put when no activator took the item page', () => {
  setWorktreeNavBotItemActivator(null)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = createHistoryStore()
  store.getState().recordViewVisit(ITEM)
  store.getState().recordWorktreeVisit(WORKTREE)
  store.getState().goBackWorktree()
  // Why: the item page never opened is worse than staying on the chat — the index must not move.
  expect(store.getState().worktreeNavHistoryIndex).toBe(1)
  expect(warn).toHaveBeenCalledOnce()
  warn.mockRestore()
})

it('distinguishes bot-lane entries sharing one workspace and replays back/forward cleanly', () => {
  const store = createHistoryStore()
  const activated: string[] = []
  setWorktreeNavBotLaneActivator((entry) => activated.push(`${entry.botId}:${entry.laneId}`))

  store.getState().recordViewVisit(LANE_HOME)
  // Suppressed worktree activation while opening the shared bot folder must not pollute history.
  const unsuppress = suppressWorktreeVisit('folder:shared-home')
  try {
    store.getState().recordWorktreeVisit('folder:shared-home')
  } finally {
    unsuppress()
  }
  store.getState().recordViewVisit(LANE_TOOLS)
  expect(store.getState().worktreeNavHistory).toEqual([LANE_HOME, LANE_TOOLS])
  expect(store.getState().worktreeNavHistoryIndex).toBe(1)

  store.getState().goBackWorktree()
  expect(activated).toEqual(['bot-a:lane-home'])
  expect(store.getState().worktreeNavHistoryIndex).toBe(0)

  store.getState().goForwardWorktree()
  expect(activated).toEqual(['bot-a:lane-home', 'bot-a:lane-tools'])
  expect(store.getState().worktreeNavHistoryIndex).toBe(1)
})

it('stays put when no activator took the bot-lane entry', () => {
  setWorktreeNavBotLaneActivator(null)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const store = createHistoryStore()
  store.getState().recordViewVisit(LANE_HOME)
  store.getState().recordViewVisit(LANE_TOOLS)
  store.getState().goBackWorktree()
  expect(store.getState().worktreeNavHistoryIndex).toBe(1)
  expect(warn).toHaveBeenCalledOnce()
  warn.mockRestore()
})
