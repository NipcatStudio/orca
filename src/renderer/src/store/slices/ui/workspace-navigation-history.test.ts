import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type { AppState } from '../../types'
import type { WorktreeNavHistoryBotItemEntry } from './workspace-navigation-bot-item'
import {
  canGoBackWorktreeHistory,
  canGoForwardWorktreeHistory,
  createWorktreeNavHistorySlice,
  setWorktreeNavActivator
} from './workspace-navigation-history'
import { setWorktreeNavBotItemActivator } from './workspace-navigation-bot-item'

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
  setWorktreeNavBotItemActivator(() => {})
})

afterEach(() => {
  setWorktreeNavActivator(null)
  setWorktreeNavBotItemActivator(null)
})

it('steps back from the chat to the item it links and forward to the chat again', () => {
  const store = createHistoryStore()
  const items: string[] = []
  const workspaces: string[] = []
  setWorktreeNavBotItemActivator((entry) => items.push(entry.itemUid))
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
