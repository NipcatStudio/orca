import { ConfirmationDialogProvider } from '../dismiss/confirmation/confirmation-dialog'
import { resolveWindowShortcutAction } from '../../../../shared/keybindings/window-shortcut-policy'
import { useEffect } from 'react'
import { defineFixture } from '../../component-fixtures/component-fixture'
import { fixtureCos, botPanelPage, stubBotPanel } from '../../component-fixtures/fixture-bot-panel'
import { makeTestBotItem } from '../../../../shared/bots/bot-item.test-fixture'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { installSharedBotHostCatalog } from '@/runtime/hosts/shared-bot-hosts/shared-bot-host-catalog'
import { publishBots } from '@/lib/bot-catalog-snapshot'
import { useAppStore } from '@/store'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { HistorySwipeIndicator } from '@/app-shell/chrome/HistorySwipeIndicator'
import { useMouseHistoryButtons } from '@/hooks/app-commands/mouse-history-buttons'
import { useWorktreeHistoryMouseButtons } from '@/hooks/app-commands/use-worktree-history-mouse-buttons'
import { registerWorkspaceShortcutIpcBridge } from '@/hooks/app-commands/workspace-shortcut-ipc-bridge'
import { useRightSidebarBotActivityItems } from '../right-sidebar/activity-bar/use-right-sidebar-bot-activity-items'
import { useRightSidebarTabRouting } from '../right-sidebar/activity-bar/use-right-sidebar-tab-routing'
import { ActivityBarButton } from '../right-sidebar/activity-bar/activity-bar-buttons'
import { RightSidebarPanelContent } from '../right-sidebar/right-sidebar-panel-content'
import { botRefKey } from '@/lib/bot-hosts'
import { useBotPanelMemory } from './use-bot-panel-memory'
import { botPanelHistory } from './bot-panel-history'
import { openBotItem } from './items/bot-item-open'

const a = { ...fixtureCos, name: 'Atlas', slack: { appId: 'A1', teamId: 'T1' } }
const b = { ...fixtureCos, id: 'bot-b', folderWorkspaceId: 'fw-b', name: 'Birch', folder: 'birch' }
const item = makeTestBotItem(11, {
  owner: { botId: a.id, name: a.name },
  title: 'Review the launch notes',
  description: 'Check the [release summary](item:12) and confirm the rollout plan.',
  doneMeans: 'The final draft is ready to share.',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  lastActivityAt: Date.now()
})
const linked = makeTestBotItem(12, {
  owner: item.owner,
  title: 'Release summary',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  lastActivityAt: Date.now()
})
const home = botPanelPage(true, null)
function setup(): void {
  stubBotPanel(
    {
      workers: [],
      inProgress: [],
      completed: [],
      automations: [],
      waits: [],
      upNext: { state: { running: false, seenAt: 0 }, items: [] }
    },
    a,
    [],
    [item]
  )()
  publishBots([a, b])
  Reflect.set(window.api, 'sharedBotHosts', {
    onChanged: () => () => {},
    list: async () => ({ sharing: true, hosts: [], requests: [] })
  })
  Reflect.set(window.api, 'botSlack', {
    state: async () => ({
      ok: true,
      value: {
        state: 'installed',
        teamId: 'T1',
        teamName: 'Acme',
        appId: 'A1',
        botUserId: 'UB',
        installerUserId: 'U1',
        installerName: 'Dana Lee'
      }
    }),
    members: async () => ({ ok: true, value: [] })
  })
  let deleted = false
  const runtime = window.api.runtime
  Reflect.set(window.api, 'runtime', {
    ...runtime,
    call: async (req: Parameters<typeof runtime.call>[0]) => {
      if (req.method === 'pairedServerAsks.list') {
        return { ok: true, result: { cards: [] } }
      }
      if (req.method === 'bots.items.owner.opened') {
        return { ok: true, result: {} }
      }
      if (req.method === 'bots.items.owner.show') {
        const uid =
          req.params && typeof req.params === 'object' && 'item' in req.params
            ? req.params.item
            : null
        if (uid === '12' || uid === linked.uid) {
          if (deleted) {
            return { ok: false, error: { code: 'not_found', message: 'Item removed' } }
          }
          return { ok: true, result: { item: linked, events: [], hasEarlier: false } }
        }
        return { ok: true, result: { item, events: [], hasEarlier: false } }
      }
      if (req.method === 'bots.list') {
        return { ok: true, result: { bots: [a, b] } }
      }
      return runtime.call(req)
    }
  })
  const ui = window.api.ui
  const events = new EventTarget()
  const listen = (name: string) => (callback: (value: unknown) => void) => {
    const listener = (event: Event): void => {
      if (event instanceof CustomEvent) {
        callback(event.detail)
      }
    }
    events.addEventListener(name, listener)
    return () => events.removeEventListener(name, listener)
  }
  const emit = (name: string, detail: unknown): boolean =>
    events.dispatchEvent(new CustomEvent(name, { detail }))
  Reflect.set(window.api, 'ui', {
    ...ui,
    onHistorySwipe: listen('progress'),
    onBotPanelHistoryNavigate: listen('commit'),
    onWorktreeHistoryNavigate: listen('shortcut'),
    setHistorySwipeAvailability: (value: unknown) => Reflect.set(window, 'availability', value)
  })
  const onKeyDown = (event: KeyboardEvent): void => {
    const action = resolveWindowShortcutAction(
      {
        type: 'keyDown',
        key: event.key,
        code: event.code,
        meta: event.metaKey,
        alt: event.altKey,
        control: event.ctrlKey,
        shift: event.shiftKey
      },
      'darwin'
    )
    if (action?.type === 'worktreeHistoryNavigate') {
      event.preventDefault()
      emit('shortcut', action.direction)
    }
  }
  Reflect.set(window, 'panelFixture', {
    onKeyDown,
    emit,
    removeLinked: () => {
      deleted = true
    },
    open: () => openBotItem(a, item.uid),
    current: () =>
      botPanelHistory.current(
        botRefKey(
          useAppStore.getState().activeWorktreeId === folderWorkspaceKey(b.folderWorkspaceId)
            ? b
            : a
        )
      ),
    root: (value: string) =>
      useAppStore
        .getState()
        .setExplorerDisplayRootForWorktree(folderWorkspaceKey(a.folderWorkspaceId), value),
    leftView: (activeView: 'terminal' | 'settings') => useAppStore.setState({ activeView }),
    left: () => {
      const s = useAppStore.getState()
      return [s.worktreeNavHistoryIndex, s.worktreeNavHistory]
    }
  })
}

function Split(): React.JSX.Element {
  useBotPanelMemory()
  useMouseHistoryButtons()
  useWorktreeHistoryMouseButtons()
  useEffect(() => {
    const cleanups: (() => void)[] = [installSharedBotHostCatalog()]
    registerWorkspaceShortcutIpcBridge(cleanups)
    const { onKeyDown } = Reflect.get(window, 'panelFixture')
    window.addEventListener('keydown', onKeyDown)
    cleanups.push(() => window.removeEventListener('keydown', onKeyDown))
    return () => cleanups.forEach((cleanup) => cleanup())
  }, [])
  const rightSidebarOpen = useAppStoreKey('rightSidebarOpen')
  const items = useRightSidebarBotActivityItems({ rightSidebarOpen })
  const { effectiveTab: tab, selectActivityTab } = useRightSidebarTabRouting(items)
  const active = useAppStoreKey('activeWorktreeId')
  return (
    <div className="flex h-[728px] bg-background text-foreground">
      <div data-app-page-column="" className="flex w-52 flex-col">
        <div className="flex h-10 items-center border-b border-border px-4 text-sm font-medium">
          Sessions
        </div>
        <div className="flex flex-col gap-2 p-3">
          {[a, b].map((bot) => {
            const id = folderWorkspaceKey(bot.folderWorkspaceId)
            return (
              <button
                key={id}
                className="rounded-md px-3 py-2 text-left text-sm aria-pressed:bg-accent"
                aria-pressed={active === id}
                onClick={() =>
                  useAppStore.setState({ activeWorktreeId: id, activeWorkspaceKey: id })
                }
              >
                {bot.name}
              </button>
            )
          })}
          <button
            className="text-xs text-muted-foreground"
            onClick={() => useAppStore.getState().toggleRightSidebar()}
          >
            Toggle panel
          </button>
          <button
            className="text-xs text-muted-foreground"
            onClick={() =>
              useAppStore.setState({
                activeWorktreeId: folderWorkspaceKey('ordinary'),
                activeWorkspaceKey: folderWorkspaceKey('ordinary')
              })
            }
          >
            Workspace
          </button>
        </div>
      </div>
      {rightSidebarOpen ? (
        <div
          data-orca-history-surface={items.panelOwner ? 'bot-panel' : undefined}
          tabIndex={-1}
          className="flex min-w-0 flex-1 flex-col border-l border-border bg-sidebar"
        >
          <div className="flex h-10 shrink-0 items-center gap-1 border-b border-border px-2">
            {items.visibleItems.map((it) => (
              <ActivityBarButton
                key={it.id}
                item={it}
                active={it.id === tab}
                onClick={() => selectActivityTab(it.id, false)}
                layout="top"
                compact={false}
              />
            ))}
          </div>
          <RightSidebarPanelContent
            effectiveTab={tab}
            tabTitle={undefined}
            rightSidebarOpen={rightSidebarOpen}
            focusVaultSearch={false}
            onVaultSearchFocusHandled={() => {}}
          />
        </div>
      ) : null}
      <HistorySwipeIndicator />
    </div>
  )
}

export const split = defineFixture({
  width: 680,
  store: {
    ...home,
    worktreeNavHistory: ['tasks', folderWorkspaceKey(a.folderWorkspaceId), 'skills'],
    worktreeNavHistoryIndex: 1,
    activeView: 'terminal',
    folderWorkspaces: [
      ...(home.folderWorkspaces ?? []),
      ...(home.folderWorkspaces ?? []).map((folder) => ({
        ...folder,
        id: 'ordinary',
        name: 'Workspace'
      })),
      ...(home.folderWorkspaces ?? []).map((folder) => ({
        ...folder,
        id: b.folderWorkspaceId,
        name: b.name
      }))
    ]
  },
  setup,
  render: () => (
    <ConfirmationDialogProvider>
      <Split />
    </ConfirmationDialogProvider>
  )
})
