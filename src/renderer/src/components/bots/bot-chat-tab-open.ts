import { sessionOpenDeps } from '@/lib/agent-session/open/session-open-deps'
import { selectWorkspaceShown } from '@/lib/workspace/creation/worktree-creation-surface'
import { activateAiVaultStructuredSession } from '@/lib/agent-session/open/activate-ai-vault-structured-session'
import { focusOpenSessionInTwinRow } from '@/lib/agent-session/open/twin-row-session-focus'
import { cancelPendingBotThreadOpen } from '@/lib/agent-session/open/bot-thread-open-lifecycle'
import { botTarget, callBotRpc, type BotOnHost, type BotRef } from '@/lib/bot-hosts'
import { readHostBots } from '@/lib/bot-catalog-snapshot'
import { isFromOwnerRouting, routeBotOpen } from '@/lib/workspace/ownership/route-bot-open'
import { activateAndRevealFolderWorkspaceWithOutcome } from '@/lib/workspace/activation/worktree-activation'
import { showChatOpenUnavailable } from '@/lib/agent-session/open/chat-open-failure-toast'
import { translate } from '@/i18n/i18n'
import { watchChatOpenIntent, type ChatOpenIntent } from '@/lib/agent-session/open/chat-open-intent'
import { runtimeTargetEnvironmentId } from '@/runtime/rpc/targets/runtime-client-target'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { selectFocusedChatTab } from '@/lib/focused-chat-workers'
import { useAppStore } from '@/store'
import type { Bot } from '../../../../shared/bot-types'
import { isBotGroupMemberSession } from '../../../../shared/bots/bot-group'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'

/** A bot's home as the catalog stamps it: on the host that listed the bot, not only this computer. */
export type BotHome = Pick<Bot, 'folderWorkspaceId'> & BotOnHost

function homeDidNotLoad(): string {
  return translate('bots.chatOpen.homeDidNotLoad', "Bot's Home didn't load.")
}

function admitHome(bot: BotHome): ReturnType<typeof activateAndRevealFolderWorkspaceWithOutcome> {
  return activateAndRevealFolderWorkspaceWithOutcome(bot.folderWorkspaceId, {
    executionHostId: bot.hostId,
    // Bots are not rows of the workspace list, so there is nothing there to reveal.
    revealInSidebar: false,
    ...(isFromOwnerRouting() ? { fromOwnerRouting: true } : {})
  })
}

async function admitServerBotHome(
  bot: BotHome,
  intent: ChatOpenIntent
): Promise<'opened' | 'refused' | 'notified' | 'stale'> {
  if (intent.moved()) {
    return 'stale'
  }
  if (bot.hostId === LOCAL_EXECUTION_HOST_ID) {
    return 'opened'
  }
  let outcome = admitHome(bot)
  if ('refused' in outcome && outcome.refused.reason === 'workspace-missing') {
    try {
      await useAppStore
        .getState()
        .fetchFolderWorkspaces({ runtimeEnvironmentId: runtimeTargetEnvironmentId(botTarget(bot)) })
    } catch {
      /* Reported below as a home that did not open, with Retry. */
    }
    if (intent.moved()) {
      return 'stale'
    }
    outcome = admitHome(bot)
  }
  return 'opened' in outcome ? 'opened' : outcome.refused.failureNotified ? 'notified' : 'refused'
}

/** The user's click on a bot chat. A pending thread link yields to it now, as to any newer navigation. */
export function clickBotOpen(): ChatOpenIntent {
  cancelPendingBotThreadOpen()
  return watchChatOpenIntent()
}

/** Opens one of the bot's chats as a focused tab, on the host that runs the bot. */
export async function openBotChatTab(
  bot: BotHome,
  sessionId: string,
  intent: ChatOpenIntent = clickBotOpen(),
  signal?: AbortSignal
): Promise<boolean> {
  const retry = (): Promise<boolean> => openBotChatTab(bot, sessionId)
  if (signal?.aborted) {
    intent.stop()
    return false
  }
  if (!isBotGroupMemberSession(sessionId)) {
    const botId =
      'id' in bot && typeof bot.id === 'string'
        ? bot.id
        : readHostBots(bot.hostId).find(
            (entry) => entry.folderWorkspaceId === bot.folderWorkspaceId
          )?.id
    if (
      botId &&
      routeBotOpen(
        { id: botId, hostId: bot.hostId, folderWorkspaceId: bot.folderWorkspaceId },
        { kind: 'chat', sessionId }
      )
    ) {
      intent.stop()
      return true
    }
    if (
      !intent.moved() &&
      focusOpenSessionInTwinRow(folderWorkspaceKey(bot.folderWorkspaceId), sessionId)
    ) {
      intent.stop()
      return true
    }
  }
  if (isBotGroupMemberSession(sessionId)) {
    const moved = intent.moved()
    intent.stop()
    if (moved) {
      return false
    }
    return activateAiVaultStructuredSession(
      { structuredSession: { sessionId, workspaceId: folderWorkspaceKey(bot.folderWorkspaceId) } },
      { retry, deps: sessionOpenDeps(signal) },
      botTarget(bot)
    )
  }
  const home = await admitServerBotHome(
    bot,
    signal ? { ...intent, moved: () => signal.aborted || intent.moved() } : intent
  ).finally(intent.stop)
  if (home !== 'opened') {
    if (home === 'refused') {
      showChatOpenUnavailable({
        message: homeDidNotLoad(),
        retry: () => void retry().catch(() => {})
      })
    }
    return false
  }
  if (signal?.aborted || intent.linkOpened()) {
    return false
  }
  const target = botTarget(bot)
  const workspaceId = folderWorkspaceKey(bot.folderWorkspaceId)
  return activateAiVaultStructuredSession(
    { structuredSession: { sessionId, workspaceId } },
    { retry, deps: sessionOpenDeps(signal) },
    target
  )
}

/** Starts a bot chat on its host from the user's click, then opens it here. */
export function startAndOpenBotChat(
  bot: BotHome,
  start: () => Promise<string>,
  onError: (error: unknown) => void
): void {
  const intent = clickBotOpen()
  void start()
    .then((sessionId) => openBotChatTab(bot, sessionId, intent))
    .catch(onError)
    .finally(intent.stop)
}

/** Opening a chat without a tab reveals it, which marks its thread seen. */
export async function markBotChatSeen(bot: BotRef, sessionIds: string[]): Promise<void> {
  if (sessionIds.length > 0) {
    await callBotRpc(bot, 'bots.chats.seen', { sessionIds }).catch(() => undefined)
  }
}

/** The chat's tab when it is the one on screen, where activating it again would change nothing. */
export function shownBotChatTab(workspaceId: string, sessionId: string): { id: string } | null {
  if (isBotGroupMemberSession(sessionId)) {
    return null
  }
  const state = useAppStore.getState()
  if (!selectWorkspaceShown(state, workspaceId)) {
    return null
  }
  const tab = selectFocusedChatTab(state, workspaceId)
  return tab?.entityId === sessionId ? tab : null
}

/** The chat is already the tab on screen, so activation records no visit; Back still steps to it. */
export function recordShownBotChatVisit(workspaceId: string): void {
  const state = useAppStore.getState()
  if (!state.isNavigatingHistory) {
    state.recordWorktreeVisit(workspaceId)
  }
}
