import { createContext, useCallback, useContext, useMemo } from 'react'
import { isLoopbackBrowserUrl } from '#shared/browser/navigation/loopback-browser-url'
import { canOpenRemoteLinkInWorkspaceBrowser } from '@/lib/browser/workspace/workspace-browser-route-eligibility'
import type { HttpLinkDestination } from '@/lib/browser/navigation/http-link-destinations'
import { resolveNativeChatHttpLinkSourceOwner } from '@/lib/browser/navigation/native-chat-http-link-source-owner'
import { useAppStore } from '@/store'
import type { Bot } from '../../../../../../shared/bot-types'
import type { BotItemLinkView } from '#shared/bots/items/bot-items'
import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { folderWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import { selectFocusedTab } from '@/lib/focused-chat-workers'
import { getKnownExecutionHostIdForWorktree } from '@/lib/workspace/ownership/worktree-runtime-owner'
import type { NativeChatWebLinkSource } from '../../../native-chat/links/actions/use-native-chat-link-actions'
import type { AppState } from '@/store/types'
import { routeBotOpen, type RoutableBotHome } from '@/lib/workspace/ownership/route-bot-open'
import { isCurrentTabWindowWorkspace } from '@/lib/workspace/ownership/window-ownership-client'
import { isHttpLinkBackgroundOpen } from '@/lib/browser/navigation/http-link-browser-placement'
import { showBrowserOpenFailure } from '@/lib/browser/workspace/workspace-browser-open-failure-toast'
import { useBotGroupFileContexts } from '../../groups/BotGroupTranscriptOwner'
import { createBotItemOwnerRoute } from '../opening/bot-item-file-open'

const noFolders: never[] = []

/** An Item's web links open beside the workspace on screen when it runs on the bot's host;
 *  otherwise (another view, or another host's browser) they open from the bot's own folder. */
export function resolveBotItemWebLinkSource(
  state: AppState,
  botHostId: ExecutionHostId
): NativeChatWebLinkSource | null {
  const worktreeId = state.activeWorktreeId
  if (
    state.activeView !== 'terminal' ||
    !worktreeId ||
    getKnownExecutionHostIdForWorktree(state, worktreeId) !== botHostId
  ) {
    return null
  }
  return { worktreeId, sourceTabId: selectFocusedTab(state, worktreeId)?.id }
}

export function useBotItemWebLinkSource(hostId: ExecutionHostId) {
  return useCallback((state: AppState) => resolveBotItemWebLinkSource(state, hostId), [hostId])
}

export type BotItemWebLinkTarget = { worktreeId: string; sourceTabId?: string }

/** Where an item's page pill opens from: the same-host active terminal workspace, else the bot's own
 *  folder workspace when its host matches; null when neither workspace can be attributed safely. */
export function resolveBotItemWebLinkTarget(
  state: AppState,
  bot: { hostId: ExecutionHostId; folderWorkspaceId: string }
): BotItemWebLinkTarget | null {
  const active = resolveBotItemWebLinkSource(state, bot.hostId)
  if (active) {
    return active
  }
  const folderWorkspaceId = folderWorkspaceKey(bot.folderWorkspaceId)
  if (getKnownExecutionHostIdForWorktree(state, folderWorkspaceId) !== bot.hostId) {
    return null
  }
  return { worktreeId: folderWorkspaceId }
}

export function resolvePinnedPageRoute(
  state: AppState,
  bot: { hostId: ExecutionHostId; folderWorkspaceId: string },
  url: string,
  destination: HttpLinkDestination
) {
  const target = resolveBotItemWebLinkTarget(state, bot)
  if (!target) {
    return null
  }
  const sourceOwner = resolveNativeChatHttpLinkSourceOwner(state, target.worktreeId)
  if (sourceOwner.kind === 'unknown') {
    return null
  }
  if (
    sourceOwner.kind === 'local'
      ? bot.hostId !== 'local'
      : (destination === 'orca' || isLoopbackBrowserUrl(url)) &&
        !canOpenRemoteLinkInWorkspaceBrowser(state, target.worktreeId, sourceOwner, url)
  ) {
    return null
  }
  return { ...target, sourceOwner, forceDestination: destination }
}

/** The item view has no tab of its own, so opens place beside the focused tab of the workspace
 *  they land in: the group room's home in its panel, else the bot's. */
export function useBotItemViewFileContext(bot: Bot, itemLinks?: readonly BotItemLinkView[]) {
  const home = (useBotItemRoom(bot) ?? bot).folderWorkspaceId
  const sourceTabId = useAppStore(
    (state) => selectFocusedTab(state, folderWorkspaceKey(home))?.id ?? ''
  )
  const context = useBotItemFileContext(bot, itemLinks, sourceTabId)
  const resolveWebLinkSource = useBotItemWebLinkSource(bot.hostId)
  return useMemo(
    () =>
      context && {
        ...context,
        fileLinkContext: { ...context.fileLinkContext, resolveWebLinkSource }
      },
    [context, resolveWebLinkSource]
  )
}

/** A group's panel: its members' items open beside the room, as the room's chat links do. */
export const BotItemRoomContext = createContext<RoutableBotHome | null>(null)

/** The room an item opens beside: only on this computer, whose editor reads a member's file in the
 *  room directly. A paired room would need a host grant (not every host, size or type has one), and
 *  a member on another host has no folder there. */
function useBotItemRoom(bot: RoutableBotHome): RoutableBotHome | undefined {
  const room = useContext(BotItemRoomContext)
  return room?.hostId === LOCAL_EXECUTION_HOST_ID && bot.hostId === room.hostId ? room : undefined
}

export function useBotItemFileContext(
  bot: RoutableBotHome,
  itemLinks?: readonly BotItemLinkView[],
  sourceTabId = ''
) {
  const { id, hostId, folderWorkspaceId } = bot
  const room = useBotItemRoom(bot)
  const member = useMemo(() => [{ id, folderWorkspaceId }], [id, folderWorkspaceId])
  const context = useBotGroupFileContexts(room ? member : noFolders, room ?? bot, sourceTabId).get(
    id
  )
  return useMemo(() => {
    if (!context) {
      return context
    }
    if (room) {
      return itemLinks ? { ...context, itemLinks } : context
    }
    const ownerBot = { id, hostId, folderWorkspaceId }
    const openInOwnerWindow = createBotItemOwnerRoute(ownerBot, false)
    const openWebInOwnerWindow = (url: string) => {
      if (isCurrentTabWindowWorkspace(folderWorkspaceKey(folderWorkspaceId), hostId)) {
        return false
      }
      const background = isHttpLinkBackgroundOpen(useAppStore.getState())
      return routeBotOpen(ownerBot, { kind: 'web', url, background }, (ok) => {
        if (!ok) {
          showBrowserOpenFailure(null)
        }
      })
    }
    return {
      ...context,
      ownerBot,
      ...(itemLinks ? { itemLinks } : {}),
      fileLinkContext: { ...context.fileLinkContext, openInOwnerWindow, openWebInOwnerWindow }
    }
  }, [context, room, id, hostId, folderWorkspaceId, itemLinks])
}
