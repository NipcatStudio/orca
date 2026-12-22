// Opening an item, or the list itself, from outside the panel (a chat's item chip, a bot row's Review):
// that bot's Items tab shows it. The ask names its bot and is taken once, by that bot's panel, however often panels remount.
import { useEffect, useSyncExternalStore } from 'react'
import { botRefKey, callBotRpc, type BotRef } from '@/lib/bot-hosts'
import { openBotHome, readBots, refreshBotHost } from '@/lib/bot-catalog'
import type { BotItemNumberOpen } from '@/lib/bot-link-open-feedback'
import { runBotThreadOpen } from '@/lib/agent-session/open/bot-thread-open-lifecycle'
import { withBotThreadOpenNavigation } from '@/lib/agent-session/open/bot-thread-open-navigation'
import { readHostBots } from '@/lib/bot-catalog-snapshot'
import { readBotGroups } from '@/lib/bot-group-catalog-snapshot'
import { routeBotOpen, runFromOwnerRouting } from '@/lib/workspace/ownership/route-bot-open'
import { isSharedBotHost } from '@/runtime/hosts/shared-bot-hosts/shared-bot-host-catalog'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import { activateAndRevealWorkspaceWithOutcome } from '@/lib/workspace/activation/worktree-activation'
import { botPanelHistory } from '../../bot-panel-history'
import { useAppStore } from '@/store'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import type { AppState } from '@/store/types'
import {
  setWorktreeNavBotItemActivator,
  type BotItemHistoryActivationContext,
  type WorktreeNavHistoryBotItemEntry
} from '@/store/slices/ui/workspace-navigation-bot-item'
import type { ExecutionHostId } from '#shared/execution-host/execution-host'
import type { Bot } from '../../../../../../shared/bot-types'
import type { BotGroup } from '../../../../../../shared/bots/groups/bot-group'
import { botOfHomeWorkspace } from '../../../../../../shared/bots/workspaces/bot-homes'
import { findBotByWorkspace } from '@/lib/bots/workspaces/bot-workspace'
import { botItemPanel } from '../../../../../../shared/bots/items/bot-item-number-panel'
import { createListenerSet } from '../../../../../../shared/collections/listener-set'
import type { ItemChatFollow } from './bot-item-beside-chat-open'
import { seedBotItemView } from '../use-bot-item-view'

export type BotItemOpenNavigation = {
  workspaceId: string | null
  workspaceExecutionHostId: ExecutionHostId | null
  activeView: AppState['activeView']
  historyIndex: number
}

export type BotItemOpenRequest = {
  bot: string
  /** Null asks for the list, closing whatever item is open over it. */
  uid: string | null
  ownerBotId?: string
  follow?: ItemChatFollow
  navigation: BotItemOpenNavigation
}

const requests = new Map<string, BotItemOpenRequest>()
const listeners = createListenerSet()

function announce(): void {
  listeners.notify()
}

function navigationSnapshot(historyIndex: number): BotItemOpenNavigation {
  const state = useAppStore.getState()
  return {
    workspaceId: state.activeWorktreeId ?? null,
    workspaceExecutionHostId: state.activeWorkspaceExecutionHostId ?? null,
    activeView: state.activeView,
    historyIndex
  }
}

function isCurrentNavigation(ask: BotItemOpenRequest): boolean {
  const state = useAppStore.getState()
  const nav = ask.navigation
  return (
    (state.activeWorktreeId ?? null) === nav.workspaceId &&
    (state.activeWorkspaceExecutionHostId ?? null) === nav.workspaceExecutionHostId &&
    state.activeView === nav.activeView &&
    state.worktreeNavHistoryIndex === nav.historyIndex
  )
}

function pruneStaleRequests(): void {
  let changed = false
  for (const [key, ask] of requests) {
    if (!isCurrentNavigation(ask)) {
      ask.follow?.cancel()
      requests.delete(key)
      changed = true
    }
  }
  if (changed) {
    announce()
  }
}

subscribeAppStoreKeys(
  ['activeWorktreeId', 'activeWorkspaceExecutionHostId', 'activeView', 'worktreeNavHistoryIndex'],
  pruneStaleRequests
)

/** The open bot page's panel shows its Items list, where Needs you leads. */
export function openBotItemList(bot: BotRef): void {
  const state = useAppStore.getState()
  const key = botRefKey(bot)
  for (const [pendingKey, pendingAsk] of requests) {
    if (pendingKey !== key) {
      pendingAsk.follow?.cancel()
      requests.delete(pendingKey)
    }
  }
  requests.get(key)?.follow?.cancel()
  state.setRightSidebarTab('bot-activity')
  state.setRightSidebarOpen(true)
  requests.set(key, {
    bot: key,
    uid: null,
    navigation: navigationSnapshot(useAppStore.getState().worktreeNavHistoryIndex)
  })
  announce()
}
export function openBotItem(
  bot: BotRef,
  uid: string,
  ownerBotId?: string,
  follow?: ItemChatFollow,
  options?: { historyIndex?: number; panelOnly?: boolean }
): void {
  const targetBot = readHostBots(bot.hostId).find((entry) => entry.id === bot.id)
  if (targetBot && routeBotOpen(targetBot, { kind: 'item', uid })) {
    follow?.cancel()
    return
  }
  const state = useAppStore.getState()
  if (!state.isNavigatingHistory && !options?.panelOnly) {
    // Why: the item detail is a page Back/Forward steps through, like a workspace's list.
    state.recordViewVisit({
      kind: 'bot-item',
      botId: bot.id,
      hostId: bot.hostId,
      itemUid: uid,
      ...(state.activeWorktreeId
        ? {
            workspaceId: state.activeWorktreeId,
            workspaceExecutionHostId: state.activeWorkspaceExecutionHostId ?? null
          }
        : {})
    })
  }
  const key = botRefKey(bot)
  // Only the newest ask survives: an unconsumed ask for another bot must not open an old item later.
  for (const [pendingKey, pendingAsk] of requests) {
    if (pendingKey !== key) {
      pendingAsk.follow?.cancel()
      requests.delete(pendingKey)
    }
  }
  requests.get(key)?.follow?.cancel()
  state.setRightSidebarTab('bot-activity')
  state.setRightSidebarOpen(true)
  const historyIndex = options?.historyIndex ?? useAppStore.getState().worktreeNavHistoryIndex
  requests.set(key, {
    bot: key,
    uid,
    ownerBotId,
    follow,
    navigation: navigationSnapshot(historyIndex)
  })
  announce()
}

/** A chat's item chip: the Items panel of the chat's home, a bot's or a group's, opens the item. */
export function openBotItemInHome(uid: string, ownerBotId?: string): void {
  const { activeWorktreeId: workspaceId, activeWorkspaceExecutionHostId: hostId } =
    useAppStore.getState()
  const home =
    findBotByWorkspace(readBots(), workspaceId, hostId ?? undefined) ??
    botOfHomeWorkspace(readBotGroups(), workspaceId)
  if (home) {
    openBotItem(home, uid, ownerBotId)
  }
}

/** Back to an item's page: reopen its workspace (with its saved host) so the bot panel takes the ask. */
function revealBotItemHistoryEntry(
  entry: WorktreeNavHistoryBotItemEntry,
  context: BotItemHistoryActivationContext
): boolean {
  if (entry.workspaceId) {
    const outcome = activateAndRevealWorkspaceWithOutcome(
      entry.workspaceId,
      entry.workspaceExecutionHostId ? { executionHostId: entry.workspaceExecutionHostId } : {}
    )
    if (!('opened' in outcome)) {
      return false
    }
  }
  const state = useAppStore.getState()
  if (state.activeView !== 'terminal') {
    state.setActiveView('terminal')
  }
  openBotItem({ id: entry.botId, hostId: entry.hostId }, entry.itemUid, undefined, undefined, {
    historyIndex: context.historyIndex
  })
  return true
}

// Why: registered here (not in the history slice) so Back reaches the same request a chip's click makes.
setWorktreeNavBotItemActivator(revealBotItemHistoryEntry)
/** The chat an item link is in: a bot's, or a group's room. */
export type BotItemLinkHome = { bot: BotRef; group: false } | { bot: BotGroup; group: true }

/**
 * An agent's link to its tracked work (`item:<n>`): the item with that number on `home`'s computer,
 * shown in the panel botItemPanel picks. `openPage` shows a bot's page first where that panel is
 * another bot's (`always`: every time, as a link opened from outside does).
 */
export async function openBotItemNumber(
  home: BotItemLinkHome,
  number: number,
  openPage: (bot: Bot) => boolean,
  options: {
    always?: Bot
    signal?: AbortSignal
    panelOnly?: boolean
    fromOwnerRouting?: boolean
  } = {}
): Promise<BotItemNumberOpen> {
  if (!options.fromOwnerRouting && !home.group) {
    const homeBot = readHostBots(home.bot.hostId).find((entry) => entry.id === home.bot.id)
    if (homeBot && routeBotOpen(homeBot, { kind: 'itemNumber', number })) {
      return 'opened'
    }
  }
  const shown = await callBotRpc<'bots.items.owner.show', { item: object }>(
    home.bot,
    'bots.items.owner.show',
    {
      item: String(number),
      newest: true,
      // A teammate's call must name the shared bot; an owner's item may be another bot's.
      ...(isSharedBotHost(home.bot.hostId) ? { botId: home.bot.id } : {})
    }
  ).catch((error: unknown) =>
    error instanceof RuntimeRpcCallError && error.code === 'not_found' ? null : undefined
  )
  if (options.signal?.aborted) {
    return 'cancelled'
  }
  if (shown === undefined) {
    return 'unreachable'
  }
  if (!shown) {
    return 'missing'
  }
  const ownerId = shown.item.owner.botId
  const place = {
    bot: home.bot,
    memberIds: home.group ? home.bot.members.map((member) => member.botId) : null
  }
  const pickPanel = () => botItemPanel(place, ownerId, readHostBots(home.bot.hostId))
  let target = pickPanel()
  if (!target) {
    await refreshBotHost(home.bot.hostId)
    if (options.signal?.aborted) {
      return 'cancelled'
    }
    target = pickPanel()
  }
  if (!target) {
    return 'missing'
  }
  const isSameHomeBot = target.panel.hostId === home.bot.hostId && target.panel.id === home.bot.id
  const targetBot = readHostBots(target.panel.hostId).find((entry) => entry.id === target.panel.id)
  if (
    !(options.fromOwnerRouting && isSameHomeBot) &&
    targetBot &&
    routeBotOpen(targetBot, { kind: 'item', uid: shown.item.uid })
  ) {
    return 'opened'
  }
  const openLocally = (): BotItemNumberOpen => {
    const page = target.opensFirst ?? options.always
    if (page && !openPage(page)) {
      return 'missing'
    }
    seedBotItemView({ hostId: home.bot.hostId, id: ownerId }, shown)
    openBotItem(target.panel, shown.item.uid, ownerId)
    return 'opened'
  }
  return options.fromOwnerRouting && isSameHomeBot
    ? runFromOwnerRouting(openLocally)
    : openLocally()
}

/** An item link's open: a newer click or navigation cancels it, so a late read can't pull focus
 *  back. `openPage` shows a bot's page as the link's own navigation, which doesn't cancel it.
 *  With `ignoreAutomaticSelection`, nor does a workspace Orca selects by itself. */
export function runBotItemLinkOpen(
  key: readonly (string | number)[],
  open: (signal: AbortSignal, openPage: (bot: Bot) => boolean) => Promise<void>,
  options?: { supersede?: boolean; ignoreAutomaticSelection?: boolean }
): Promise<void> {
  return runBotThreadOpen(
    JSON.stringify(key),
    (signal) =>
      withBotThreadOpenNavigation(
        signal,
        (navigate) => open(signal, (bot) => navigate(() => openBotHome(bot))),
        options
      ),
    options
  )
}

/** Whether `bot`'s panel is about to be told what to show, so it restores and marks nothing first. */
export function hasPendingBotItemOpenRequest(bot: BotRef): boolean {
  const ask = requests.get(botRefKey(bot))
  return ask !== undefined && isCurrentNavigation(ask)
}

/** The ask waiting for `bot`'s panel to take it, or null. */
export function usePendingBotItemOpenRequest(bot: BotRef): BotItemOpenRequest | null {
  const key = botRefKey(bot)
  const pending = useSyncExternalStore(listeners.subscribe, () => requests.get(key) ?? null)
  return pending && isCurrentNavigation(pending) ? pending : null
}

/** Drops `ask` when the user stayed where they were instead of going to it, so nothing opens it later. */
export function declineBotItemOpenRequest(ask: BotItemOpenRequest): void {
  if (requests.get(ask.bot) === ask) {
    ask.follow?.cancel()
    requests.delete(ask.bot)
    announce()
  }
}

/** Takes the ask for `bot`, once: hands an item's uid to `open`, or shows the list. */
export function useBotItemOpenRequest(
  bot: BotRef,
  open: (uid: string, ownerBotId?: string, follow?: ItemChatFollow) => void,
  panelKey?: string,
  showList?: () => void
): void {
  const pending = usePendingBotItemOpenRequest(bot)
  useEffect(() => {
    if (!pending || requests.get(pending.bot) !== pending) {
      return
    }
    requests.delete(pending.bot)
    announce()
    if (isCurrentNavigation(pending)) {
      if (pending.uid === null) {
        showList?.()
      } else {
        open(pending.uid, pending.ownerBotId, pending.follow)
        if (panelKey) {
          botPanelHistory.visit(panelKey, { tab: 'bot-activity', itemUid: pending.uid })
        }
      }
    }
  }, [pending, open, panelKey, showList])
}
