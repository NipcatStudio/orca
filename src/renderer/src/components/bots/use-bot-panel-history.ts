import { useLayoutEffect, useRef } from 'react'
import { useAppStore } from '@/store'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import type { BotRef } from '@/lib/bot-hosts'
import type { ActiveRightSidebarTab } from '#shared/ui-chrome/ui-chrome-types'
import { BOT_PANEL_SELECTOR } from '#shared/history-swipe/history-swipe-surface-targets'
import { botPanelHistory, type PanelEntry } from './bot-panel-history'
import {
  botConnectorRowKey,
  openBotConnectorPage,
  useSelectedConnector
} from '../../lib/bots/settings/bot-connector-page'
import {
  setBotSettingsPlace,
  useBotSettingsPlace
} from '../../lib/bots/settings/bot-settings-place'
import { restorePanelItem, usePanelItemUid } from './items/use-bot-item-walk'
import { hasPendingBotItemOpenRequest } from './items/opening/bot-item-open'

export type PanelOwner = { key: string; ref: BotRef }

function show(key: string, workspace: string, entry: PanelEntry): void {
  const state = useAppStore.getState()
  const panel = document.querySelector<HTMLElement>(BOT_PANEL_SELECTOR)
  // Keep the next shortcut in the same column if its focused control unmounts.
  if (panel?.contains(document.activeElement)) {
    panel.focus({ preventScroll: true })
  }
  if (entry.tab === 'bot-activity') {
    if (!entry.settings) {
      restorePanelItem(key, entry.itemUid)
    }
    setBotSettingsPlace('panel', entry.settings ?? null)
  } else if (entry.tab === 'bot-connectors') {
    openBotConnectorPage(entry.rowKey)
  } else if (entry.tab === 'explorer') {
    if (entry.root === undefined) {
      const roots = { ...state.explorerDisplayRootByWorktree }
      delete roots[workspace]
      useAppStore.setState({ explorerDisplayRootByWorktree: roots })
    } else {
      state.setExplorerDisplayRootForWorktree(workspace, entry.root)
    }
  }
  state.setRightSidebarTab(entry.tab)
}

export function useBotPanelHistory(
  owner: PanelOwner | null,
  tab: ActiveRightSidebarTab,
  requested: boolean
): void {
  const key = owner?.key ?? ''
  const workspace = useAppStoreKey('activeWorktreeId', (activeWorktreeId) =>
    key ? activeWorktreeId : null
  )
  const root = useAppStoreKey('explorerDisplayRootByWorktree', (roots) =>
    workspace && tab === 'explorer' ? roots[workspace] : undefined
  )
  const settings = useBotSettingsPlace('panel', owner?.ref ?? { id: '', hostId: 'local' })
  const connector = useSelectedConnector()
  const itemUid = usePanelItemUid(key)
  const previous = useRef<string | null>(null)

  useLayoutEffect(() => {
    if (!key || !workspace) {
      return
    }
    return botPanelHistory.attach({ key, show: (entry) => show(key, workspace, entry) })
  }, [key, workspace])

  useLayoutEffect(() => {
    const entering = previous.current !== key
    previous.current = key
    if (!owner || !workspace) {
      return
    }
    const saved = botPanelHistory.current(key)
    const pending = hasPendingBotItemOpenRequest(owner.ref)
    if (entering && saved && !requested && !pending) {
      show(key, workspace, saved)
      return
    }
    if (tab === 'bot-activity') {
      // An external open may still be asking the settings guard. Don't record the intervening list.
      if (pending && saved) {
        return
      }
      botPanelHistory.visit(key, settings ? { tab, settings } : { tab, itemUid })
    } else if (tab === 'bot-connectors') {
      const rowKey = connector?.startsWith(botConnectorRowKey(owner.ref, '')) ? connector : null
      botPanelHistory.visit(key, { tab, rowKey })
    } else if (tab === 'explorer') {
      botPanelHistory.visit(key, { tab, root })
    } else if (tab === 'bot-chats' || tab === 'bot-people') {
      botPanelHistory.visit(key, { tab })
    }
  }, [owner, key, workspace, tab, settings, connector, itemUid, root, requested])
}
