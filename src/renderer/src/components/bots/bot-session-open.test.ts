import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The slice of the app store a bot open and a thread link's navigation watch read. */
type StoreState = {
  activeView: string
  activeWorkspaceKey: string | null
  activeWorktreeId: string | null
  activeWorkspaceExecutionHostId: string | null
  activePendingCreationId: string | null
  startPages: readonly unknown[]
  unifiedTabsByWorktree: Record<string, readonly string[]>
  fetchFolderWorkspaces: (args: unknown) => Promise<void>
  isNavigatingHistory: boolean
  recordWorktreeVisit: (worktreeId: string) => void
  recordViewVisit: (entry: unknown) => void
}
/** Called as zustand calls its listeners, with the state after and before the write. */
type StoreListener = (state: StoreState, previous: StoreState) => void

const mocks = vi.hoisted(() => {
  const listeners = new Set<StoreListener>()
  const state: StoreState = {
    activeView: 'terminal',
    activeWorkspaceKey: 'folder:elsewhere',
    activeWorktreeId: 'folder:elsewhere',
    activeWorkspaceExecutionHostId: null,
    activePendingCreationId: null,
    startPages: [],
    unifiedTabsByWorktree: {},
    fetchFolderWorkspaces: async () => {},
    isNavigatingHistory: false,
    recordWorktreeVisit: vi.fn(),
    recordViewVisit: vi.fn()
  }
  const write = (change: () => void): void => {
    const previous = { ...state }
    change()
    listeners.forEach((listener) => listener(state, previous))
  }
  return {
    state,
    listeners,
    fetchFolderWorkspaces: vi.fn(),
    admit: vi.fn(),
    activate: vi.fn(),
    shownChat: vi.fn<() => { entityId: string; id: string } | null>(() => null),
    unavailable: vi.fn(),
    callBotRpc: vi.fn(),
    readHostBots: vi.fn(() => []),
    fromOwnerRouting: vi.fn(() => false),
    routeBotOpen: vi.fn(() => false),
    /** The user shows another workspace, as a workspace switch writes the store. */
    show: (workspace: string): void =>
      write(() => {
        state.activeWorkspaceKey = workspace
        state.activeWorktreeId = workspace
      }),
    /** The pending-creation row's click: setActivePendingWorktreeCreation writes only this field. */
    pickPending: (creationId: string | null): void =>
      write(() => {
        state.activePendingCreationId = creationId
      }),
    /** A server tab frame: tabs change inside a workspace; which workspace is shown does not. */
    tabFrame: (workspace: string, tabs: readonly string[]): void =>
      write(() => {
        state.unifiedTabsByWorktree = { ...state.unifiedTabsByWorktree, [workspace]: tabs }
      }),
    /** A store write that changes no workspace selection, like a catalog read. */
    touch: (): void => write(() => {})
  }
})

vi.mock('@/store', () => ({
  useAppStore: {
    getState: () => mocks.state,
    subscribe: (listener: StoreListener) => {
      mocks.listeners.add(listener)
      return () => mocks.listeners.delete(listener)
    }
  }
}))
vi.mock('@/lib/workspace/activation/worktree-activation', () => ({
  activateAndRevealFolderWorkspaceWithOutcome: mocks.admit
}))
vi.mock('@/lib/agent-session/open/activate-ai-vault-structured-session', () => ({
  activateAiVaultStructuredSession: mocks.activate
}))
vi.mock('@/lib/agent-session/open/chat-open-failure-toast', () => ({
  showChatOpenUnavailable: mocks.unavailable
}))
vi.mock('@/i18n/i18n', () => ({
  translate: (_key: string, fallback: string) => fallback
}))
vi.mock('@/lib/agent-session/open/bot-link-item-target', () => ({ targetBotChatLatest: vi.fn() }))
vi.mock('@/lib/focused-chat-workers', () => ({ selectFocusedChatTab: mocks.shownChat }))
vi.mock('@/lib/bot-catalog-snapshot', () => ({ readHostBots: mocks.readHostBots }))
vi.mock('@/lib/workspace/ownership/route-bot-open', () => ({
  isFromOwnerRouting: mocks.fromOwnerRouting,
  routeBotOpen: mocks.routeBotOpen
}))
vi.mock('@/lib/text-input/focus/native-chat-composer-focus-intent', () => ({
  requestNativeChatComposerFocus: vi.fn()
}))
vi.mock('@/runtime/rpc/targets/runtime-client-target', () => ({
  runtimeTargetEnvironmentId: (target: { kind: string; environmentId?: string }) =>
    target.kind === 'environment' ? target.environmentId : null
}))
vi.mock('@/lib/bots-changed-window-event', () => ({ onBotsChanged: () => () => {} }))
vi.mock('@/lib/bot-hosts', () => ({
  botRefKey: (bot: { hostId: string; id: string }) => `${bot.hostId}\u0000${bot.id}`,
  botTarget: (bot: { hostId: string }) =>
    bot.hostId === 'local'
      ? { kind: 'local' }
      : { kind: 'environment', environmentId: bot.hostId.replace('runtime:', '') },
  callBotRpc: mocks.callBotRpc
}))

import {
  cancelPendingBotThreadOpen,
  runBotThreadOpen
} from '@/lib/agent-session/open/bot-thread-open-lifecycle'
import { withBotThreadOpenNavigation } from '@/lib/agent-session/open/bot-thread-open-navigation'
import { watchChatOpenIntent } from '@/lib/agent-session/open/chat-open-intent'
import { isWorktreeVisitSuppressed } from '@/store/slices/ui/workspace-navigation-bot-lane'
import {
  openBotChatTab,
  openBotLane,
  openBotSession,
  startAndOpenBotChat
} from './chats/bot-session-open'

const opened = { opened: {} }
const missing = { refused: { reason: 'workspace-missing', failureNotified: false } }
const blocked = { refused: { reason: 'path-blocked', failureNotified: true } }
const serverBot = { id: 'bot-1', folderWorkspaceId: 'home-1', hostId: 'runtime:env-1' } as const
const chatOne = { structuredSession: { sessionId: 'chat-1', workspaceId: 'folder:home-1' } }

/** Host calls that would start or reset a chat; recovery must never make them. */
function hostStartsOrResets(): unknown[] {
  return mocks.callBotRpc.mock.calls
    .map(([, method]) => method)
    .filter((method) => method === 'bots.session.start' || method === 'bots.chat.reset')
}

/** A folder-list read that stays pending until `answer` runs, which also lists the Home. */
function heldFolderList(): { answer: () => void } {
  let answer = (): void => {}
  mocks.fetchFolderWorkspaces.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        answer = () => {
          mocks.admit.mockReturnValue(opened)
          resolve()
        }
      })
  )
  return { answer: () => answer() }
}

/** An external thread link still opening; `signal` aborts when a newer navigation takes over. */
function pendingThreadLink(key: string): { signal: AbortSignal } {
  let signal: AbortSignal | undefined
  void runBotThreadOpen(
    key,
    (abort) =>
      new Promise<void>((resolve) => {
        signal = abort
        abort.addEventListener('abort', () => resolve())
      })
  )
  if (!signal) {
    throw new Error('the thread link did not start')
  }
  return { signal }
}

function reset(): void {
  cancelPendingBotThreadOpen()
  vi.clearAllMocks()
  mocks.listeners.clear()
  mocks.state.activeWorkspaceKey = 'folder:elsewhere'
  mocks.state.activeWorktreeId = 'folder:elsewhere'
  mocks.state.activePendingCreationId = null
  mocks.state.startPages = []
  mocks.state.unifiedTabsByWorktree = {}
  mocks.state.isNavigatingHistory = false
  mocks.state.fetchFolderWorkspaces = mocks.fetchFolderWorkspaces
  mocks.fetchFolderWorkspaces.mockResolvedValue(undefined)
  mocks.activate.mockResolvedValue(true)
  mocks.shownChat.mockReturnValue(null)
  mocks.callBotRpc.mockResolvedValue(undefined)
  mocks.readHostBots.mockReturnValue([])
  mocks.fromOwnerRouting.mockReturnValue(false)
  mocks.routeBotOpen.mockReturnValue(false)
}

describe('openBotChatTab', () => {
  beforeEach(reset)

  it('admits an owner-routed Home without routing it back to another window', async () => {
    mocks.fromOwnerRouting.mockReturnValue(true)
    mocks.admit.mockReturnValue(opened)
    await expect(openBotChatTab(serverBot, 'chat-1')).resolves.toBe(true)
    expect(mocks.admit).toHaveBeenCalledWith('home-1', {
      executionHostId: 'runtime:env-1',
      revealInSidebar: false,
      fromOwnerRouting: true
    })
  })

  it('routes a chat to its owning window before admitting Home or opening locally', async () => {
    mocks.routeBotOpen.mockReturnValue(true)
    await expect(openBotChatTab(serverBot, 'chat-1')).resolves.toBe(true)
    expect(mocks.routeBotOpen).toHaveBeenCalledWith(serverBot, {
      kind: 'chat',
      sessionId: 'chat-1'
    })
    expect(mocks.admit).not.toHaveBeenCalled()
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(mocks.listeners.size).toBe(0)
  })

  it('retires an older pending open when the user reopens the visible bot chat', () => {
    mocks.show('folder:home-1')
    mocks.shownChat.mockReturnValue({ entityId: 'chat-1', id: 'tab-1' })
    const older = watchChatOpenIntent('pending-chat')
    try {
      openBotSession(serverBot, 'chat-1')
      expect(older.moved()).toBe(true)
      // Why: the chat is already on screen, so activation records no visit; Back must still reach it.
      expect(mocks.state.recordWorktreeVisit).toHaveBeenCalledWith('folder:home-1')
      expect(mocks.listeners.size).toBe(0)
    } finally {
      older.stop()
    }
  })

  it('opens a server bot Home before the chat, on the bot’s host', async () => {
    mocks.admit.mockReturnValue(opened)
    await expect(openBotChatTab(serverBot, 'chat-1')).resolves.toBe(true)
    expect(mocks.admit).toHaveBeenCalledWith('home-1', {
      executionHostId: 'runtime:env-1',
      revealInSidebar: false
    })
    expect(mocks.activate).toHaveBeenCalledWith(
      chatOne,
      expect.objectContaining({ retry: expect.any(Function) }),
      { kind: 'environment', environmentId: 'env-1' }
    )
    expect(mocks.admit.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.activate.mock.invocationCallOrder[0]
    )
    expect(mocks.listeners.size).toBe(0)
  })

  it('offers Retry when the Home list failed, and Retry opens the same chat once it loads', async () => {
    mocks.admit.mockReturnValue(missing)
    mocks.fetchFolderWorkspaces.mockRejectedValueOnce(new Error('list failed'))
    await expect(openBotChatTab(serverBot, 'chat-1')).resolves.toBe(false)
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(mocks.unavailable).toHaveBeenCalledTimes(1)
    const { retry, message, detail } = mocks.unavailable.mock.calls[0][0]
    // One plain body line; there is no raw output, so no details disclosure.
    expect(message).toBe("Bot's Home didn't load.")
    expect(detail).toBeUndefined()

    mocks.fetchFolderWorkspaces.mockImplementationOnce(async () => {
      mocks.admit.mockReturnValue(opened)
    })
    retry()
    await vi.waitFor(() => expect(mocks.activate).toHaveBeenCalledTimes(1))
    expect(mocks.activate.mock.calls[0][0]).toEqual(chatOne)
    expect(hostStartsOrResets()).toEqual([])
  })

  it('a failed chat open’s Retry repeats the Home step too', async () => {
    mocks.admit.mockReturnValue(opened)
    await openBotChatTab(serverBot, 'chat-1')
    const retry: unknown = mocks.activate.mock.calls[0][1]?.retry
    mocks.admit.mockClear()
    expect(retry).toBeTypeOf('function')
    if (typeof retry === 'function') {
      await retry()
    }
    expect(mocks.admit).toHaveBeenCalledTimes(1)
    expect(mocks.activate).toHaveBeenCalledTimes(2)
    expect(mocks.activate.mock.calls[1][0]).toEqual(chatOne)
  })

  it('a blocked Home path keeps its own notice; the chat row reopens the same chat once the path is back', async () => {
    mocks.admit.mockReturnValue(blocked)
    await expect(openBotChatTab(serverBot, 'chat-1')).resolves.toBe(false)
    expect(mocks.unavailable).not.toHaveBeenCalled()
    expect(mocks.activate).not.toHaveBeenCalled()

    // The folder is back; the user clicks the chat's row in the bot's Chats list.
    mocks.admit.mockReturnValue(opened)
    openBotSession(serverBot, 'chat-1')
    await vi.waitFor(() => expect(mocks.activate).toHaveBeenCalledTimes(1))
    expect(mocks.activate.mock.calls[0][0]).toEqual(chatOne)
    expect(hostStartsOrResets()).toEqual([])
  })

  it('opens a bot on this computer without a Home step', async () => {
    await openBotChatTab({ ...serverBot, hostId: 'local' }, 'chat-1')
    expect(mocks.admit).not.toHaveBeenCalled()
    expect(mocks.activate).toHaveBeenCalledTimes(1)
  })

  it('cancels a pending thread link at the click, before the Home list loads', async () => {
    const older = pendingThreadLink('link-a')
    mocks.admit.mockReturnValue(missing)
    const list = heldFolderList()
    const open = openBotChatTab(serverBot, 'chat-1')
    expect(older.signal.aborted).toBe(true)
    list.answer()
    await expect(open).resolves.toBe(true)
    expect(mocks.activate).toHaveBeenCalledTimes(1)
  })

  it('yields to a thread link opened while the Home list loads, leaving it pending', async () => {
    mocks.admit.mockReturnValue(missing)
    const list = heldFolderList()
    const open = openBotChatTab(serverBot, 'chat-1')
    const newer = pendingThreadLink('link-b')
    list.answer()
    await expect(open).resolves.toBe(false)
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(newer.signal.aborted).toBe(false)
  })

  it('leaves a newer thread link opening when the older chat’s Home list answers', async () => {
    // Admitting the Home selects it, which the link's own navigation watch reads as a newer move.
    mocks.admit.mockImplementation(() => {
      if (mocks.fetchFolderWorkspaces.mock.calls.length === 0) {
        return missing
      }
      mocks.show('folder:home-1')
      return opened
    })
    let answer = (): void => {}
    mocks.fetchFolderWorkspaces.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          answer = resolve
        })
    )
    const open = openBotChatTab(serverBot, 'chat-1')
    await vi.waitFor(() => expect(mocks.fetchFolderWorkspaces).toHaveBeenCalledTimes(1))
    let link: AbortSignal | undefined
    void runBotThreadOpen('link-b', (signal) => {
      link = signal
      return withBotThreadOpenNavigation(
        signal,
        () => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()))
      )
    })
    answer()
    await expect(open).resolves.toBe(false)
    expect(mocks.admit).toHaveBeenCalledTimes(1)
    expect(mocks.state.activeWorkspaceKey).toBe('folder:elsewhere')
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(link?.aborted).toBe(false)
  })

  it('stays put when the user moves to another workspace while the Home list loads', async () => {
    mocks.admit.mockReturnValue(missing)
    const list = heldFolderList()
    const open = openBotChatTab(serverBot, 'chat-1')
    mocks.show('folder:other')
    list.answer()
    await expect(open).resolves.toBe(false)
    expect(mocks.admit).toHaveBeenCalledTimes(1)
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(mocks.unavailable).not.toHaveBeenCalled()
    expect(mocks.state.activeWorkspaceKey).toBe('folder:other')
  })

  it('stays put when the user goes elsewhere and comes back while the Home list loads', async () => {
    mocks.admit.mockReturnValue(missing)
    const list = heldFolderList()
    const open = openBotChatTab(serverBot, 'chat-1')
    mocks.show('folder:other')
    mocks.show('folder:elsewhere')
    list.answer()
    await expect(open).resolves.toBe(false)
    expect(mocks.admit).toHaveBeenCalledTimes(1)
    expect(mocks.activate).not.toHaveBeenCalled()
  })

  it('stays put when the user picks a workspace still being created while the Home list loads', async () => {
    mocks.admit.mockReturnValue(missing)
    const list = heldFolderList()
    const open = openBotChatTab(serverBot, 'chat-1')
    mocks.pickPending('creation-1')
    list.answer()
    await expect(open).resolves.toBe(false)
    expect(mocks.admit).toHaveBeenCalledTimes(1)
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(mocks.state.activePendingCreationId).toBe('creation-1')
  })

  it('stays put when the user picks a pending workspace and leaves it while the Home list loads', async () => {
    mocks.admit.mockReturnValue(missing)
    const list = heldFolderList()
    const open = openBotChatTab(serverBot, 'chat-1')
    mocks.pickPending('creation-1')
    mocks.pickPending(null)
    list.answer()
    await expect(open).resolves.toBe(false)
    expect(mocks.admit).toHaveBeenCalledTimes(1)
    expect(mocks.activate).not.toHaveBeenCalled()
  })

  it('still opens when a server tab frame lands while the Home list loads', async () => {
    mocks.admit.mockReturnValue(missing)
    const list = heldFolderList()
    const open = openBotChatTab(serverBot, 'chat-1')
    mocks.tabFrame('folder:elsewhere', ['agent-session:chat-2'])
    list.answer()
    await expect(open).resolves.toBe(true)
    expect(mocks.activate).toHaveBeenCalledTimes(1)
  })

  it('still opens when only the catalog changes while the Home list loads', async () => {
    mocks.admit.mockReturnValue(missing)
    const list = heldFolderList()
    const open = openBotChatTab(serverBot, 'chat-1')
    mocks.touch()
    list.answer()
    await expect(open).resolves.toBe(true)
    expect(mocks.admit).toHaveBeenCalledTimes(2)
    expect(mocks.activate).toHaveBeenCalledTimes(1)
  })
})

describe('startAndOpenBotChat', () => {
  beforeEach(() => {
    reset()
    mocks.admit.mockReturnValue(opened)
  })

  it('opens the started chat when the user stayed where they clicked', async () => {
    startAndOpenBotChat(serverBot, async () => 'chat-1', vi.fn())
    await vi.waitFor(() => expect(mocks.activate).toHaveBeenCalledTimes(1))
    expect(mocks.admit).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(mocks.listeners.size).toBe(0))
  })

  it('leaves the window where the user moved while the host started the chat', async () => {
    let started = (_sessionId: string): void => {}
    startAndOpenBotChat(
      serverBot,
      () =>
        new Promise<string>((resolve) => {
          started = resolve
        }),
      vi.fn()
    )
    mocks.show('folder:other')
    started('chat-1')
    await vi.waitFor(() => expect(mocks.listeners.size).toBe(0))
    await Promise.resolve()
    expect(mocks.admit).not.toHaveBeenCalled()
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(mocks.state.activeWorkspaceKey).toBe('folder:other')
  })

  it('leaves a pending workspace the user picked while the host started the chat in front', async () => {
    let started = (_sessionId: string): void => {}
    startAndOpenBotChat(
      serverBot,
      () =>
        new Promise<string>((resolve) => {
          started = resolve
        }),
      vi.fn()
    )
    mocks.pickPending('creation-1')
    started('chat-1')
    await vi.waitFor(() => expect(mocks.listeners.size).toBe(0))
    await Promise.resolve()
    expect(mocks.admit).not.toHaveBeenCalled()
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(mocks.state.activePendingCreationId).toBe('creation-1')
  })

  it('cancels a pending thread link at the click, before the host starts the chat', () => {
    const older = pendingThreadLink('link-a')
    startAndOpenBotChat(serverBot, () => new Promise<string>(() => {}), vi.fn())
    expect(older.signal.aborted).toBe(true)
  })

  it('yields to a thread link opened while the host started the chat', async () => {
    let started = (_sessionId: string): void => {}
    startAndOpenBotChat(
      serverBot,
      () =>
        new Promise<string>((resolve) => {
          started = resolve
        }),
      vi.fn()
    )
    const newer = pendingThreadLink('link-b')
    started('chat-1')
    await vi.waitFor(() => expect(mocks.listeners.size).toBe(0))
    await Promise.resolve()
    expect(mocks.admit).not.toHaveBeenCalled()
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(newer.signal.aborted).toBe(false)
  })

  it('reports a failed start and stops watching', async () => {
    const onError = vi.fn()
    startAndOpenBotChat(serverBot, () => Promise.reject(new Error('no agent')), onError)
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(mocks.listeners.size).toBe(0))
    expect(mocks.activate).not.toHaveBeenCalled()
  })
})

describe('openBotLane', () => {
  beforeEach(() => {
    reset()
    mocks.admit.mockReturnValue(opened)
  })

  it('opens the lane active session, suppresses bare folder visit, and records bot-lane visit', async () => {
    mocks.callBotRpc.mockImplementation(async (_bot: unknown, method: string) => {
      if (method === 'bots.lanes') {
        return {
          lanes: [
            {
              id: 'lane-tools',
              botId: 'bot-1',
              homeOf: 'owner',
              slug: 'tools',
              name: 'Tools',
              purpose: 'Tools',
              charterRevision: 1,
              currentChatId: 'chat-gen2',
              currentSessionId: 'chat-gen2-live',
              state: 'active',
              sortOrder: 1,
              version: 2,
              createdAt: 1,
              updatedAt: 2
            }
          ]
        }
      }
      return undefined
    })
    let suppressedDuringAdmit = false
    mocks.admit.mockImplementation(() => {
      suppressedDuringAdmit = isWorktreeVisitSuppressed('folder:home-1')
      return opened
    })

    await expect(openBotLane(serverBot, 'lane-tools')).resolves.toBe(true)
    expect(suppressedDuringAdmit).toBe(true)
    expect(isWorktreeVisitSuppressed('folder:home-1')).toBe(false)
    expect(mocks.state.recordViewVisit).toHaveBeenCalledWith({
      kind: 'bot-lane',
      hostId: 'runtime:env-1',
      botId: 'bot-1',
      laneId: 'lane-tools'
    })
    expect(mocks.activate).toHaveBeenCalledWith(
      { structuredSession: { sessionId: 'chat-gen2-live', workspaceId: 'folder:home-1' } },
      expect.any(Object),
      { kind: 'environment', environmentId: 'env-1' }
    )
    expect(mocks.callBotRpc).toHaveBeenCalledWith(serverBot, 'bots.chats.seen', {
      sessionIds: ['chat-gen2-live']
    })
  })

  it('lazily ensures a session via bots.lane.reset with onlyIfGone when currentSessionId is null', async () => {
    mocks.callBotRpc.mockImplementation(async (_bot: unknown, method: string, params: unknown) => {
      if (method === 'bots.lanes') {
        return {
          lanes: [
            {
              id: 'lane-new',
              botId: 'bot-1',
              homeOf: 'owner',
              slug: 'new-lane',
              name: 'New Lane',
              purpose: 'New',
              charterRevision: 1,
              currentChatId: null,
              currentSessionId: null,
              state: 'active',
              sortOrder: 1,
              version: 1,
              createdAt: 1,
              updatedAt: 1
            }
          ]
        }
      }
      if (method === 'bots.lane.reset') {
        expect(params).toEqual({ botId: 'bot-1', slug: 'new-lane', onlyIfGone: true })
        return { currentChatId: 'chat-lazy', currentSessionId: 'chat-lazy' }
      }
      return undefined
    })

    await expect(openBotLane({ ...serverBot, hostId: 'local' }, 'lane-new')).resolves.toBe(true)
    expect(mocks.activate).toHaveBeenCalledWith(
      { structuredSession: { sessionId: 'chat-lazy', workspaceId: 'folder:home-1' } },
      expect.any(Object),
      { kind: 'local' }
    )
  })

  it('skips recording history on replay and cancels when the user moves while resolving', async () => {
    let resolveLanes = (): void => {}
    mocks.callBotRpc.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLanes = () =>
            resolve({
              lanes: [
                {
                  id: 'lane-tools',
                  botId: 'bot-1',
                  homeOf: 'owner',
                  slug: 'tools',
                  name: 'Tools',
                  purpose: 'Tools',
                  charterRevision: 1,
                  currentChatId: 'chat-3',
                  currentSessionId: 'chat-3',
                  state: 'active',
                  sortOrder: 1,
                  version: 3,
                  createdAt: 1,
                  updatedAt: 3
                }
              ]
            })
        })
    )
    const pending = openBotLane(serverBot, 'lane-tools', { fromHistory: true })
    mocks.show('folder:other')
    resolveLanes()
    await expect(pending).resolves.toBe(false)
    expect(mocks.state.recordViewVisit).not.toHaveBeenCalled()
    expect(mocks.activate).not.toHaveBeenCalled()
    expect(mocks.listeners.size).toBe(0)
  })
})
