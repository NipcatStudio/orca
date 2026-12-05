import { activateAiVaultStructuredSession } from '@/lib/agent-session/open/activate-ai-vault-structured-session'
import { cancelPendingBotThreadOpen } from '@/lib/agent-session/open/bot-thread-open-lifecycle'
import { targetBotChatLatest } from '@/lib/agent-session/open/bot-link-item-target'
import type { BotRef } from '@/lib/bot-hosts'
import { cancelPendingChatOpen } from '@/lib/agent-session/open/chat-open-intent'
import { parseExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { revealWorkerPane } from '@/lib/open-orchestration-worker'
import { requestNativeChatComposerFocus } from '@/components/native-chat/composer/focus/native-chat-composer-focus-intent'
import { structuredAgentSessionTabId } from '../../../../shared/agent-session/view/structured-agent-session-projection'
import type { Bot } from '../../../../shared/bot-types'
import type { BotChatTreeChat } from '../../../../shared/bots/bot-chat-tree'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { openAgentSessionHistoryModal } from '../right-sidebar/ai-vault/panel/agent-session-history-modal'
import { openBotAutomation } from './bot-automation-open'
import { openWorkspaceHomeChatRow, resolveWorkspaceAction } from './workspace-agent-target'
import {
  markBotChatSeen,
  openBotChatTab,
  recordShownBotChatVisit,
  shownBotChatTab,
  startAndOpenBotChat,
  type BotHome
} from './bot-chat-tab-open'
import { openBotLane } from './bot-lane-open'

export { openBotChatTab, openBotLane, startAndOpenBotChat }
export { markBotChatSeen as markSeen }

export async function openReviewedBotChat(
  bot: Bot,
  sessionId: string,
  signal?: AbortSignal
): Promise<boolean> {
  const opened = await openBotChatTab(bot, sessionId, undefined, signal)
  if (opened && !signal?.aborted) {
    void markBotChatSeen(bot, [sessionId])
  }
  return opened
}

/** Opens one of the agent's chats as a focused tab in `workspaceId` (defaulting to the agent's Home).
 *  The chat already on screen goes to its newest output, its composer focused with the usual glow. */
export function openBotSession(bot: BotHome & BotRef, sessionId: string): void
export function openBotSession(bot: Bot, sessionId: string, workspaceId?: string): void
export function openBotSession(
  bot: Bot | (BotHome & BotRef),
  sessionId: string,
  workspaceId?: string
): void {
  // Only a viewed teammate's workspace resolves elsewhere; any other open is the agent's own Home.
  const resolved = workspaceId && 'name' in bot ? resolveWorkspaceAction(bot, workspaceId) : null
  const teammate = resolved?.isOwnWorkspace === false ? resolved : null
  const shown = shownBotChatTab(
    resolved?.workspaceId ?? folderWorkspaceKey(bot.folderWorkspaceId),
    sessionId
  )
  if (shown) {
    recordShownBotChatVisit(resolved?.workspaceId ?? folderWorkspaceKey(bot.folderWorkspaceId))
    cancelPendingBotThreadOpen()
    cancelPendingChatOpen()
    targetBotChatLatest(sessionId)
    requestNativeChatComposerFocus(shown.id, { revealDraft: true })
    return
  }
  if (!teammate) {
    const agent = resolved?.agent ?? bot
    void openBotChatTab(agent, sessionId).then((opened) =>
      opened ? markBotChatSeen(agent, [sessionId]) : undefined
    )
    return
  }
  if (!teammate.target) {
    return
  }
  void activateAiVaultStructuredSession(
    { structuredSession: { sessionId, workspaceId: teammate.workspaceId } },
    undefined,
    teammate.activationTarget
  )
}

/** Opens a chat row from the Chats panel inside `workspaceId` (defaulting to the agent's Home). */
export function openWorkspaceChatRow(bot: Bot, chat: BotChatTreeChat, workspaceId?: string): void {
  const { run } = chat
  if (run) {
    // A terminal run has no chat: its terminal is what opens, else its run record.
    const host = parseExecutionHostId(bot.hostId)
    if (run.worktreeId && run.paneKey) {
      revealWorkerPane(run.worktreeId, run.paneKey, host?.kind === 'runtime' ? host.id : undefined)
    } else {
      openBotAutomation(bot.hostId, run.automationId, run.runId)
    }
    return
  }
  const resolved = resolveWorkspaceAction(bot, workspaceId)
  if (chat.closed) {
    openAgentSessionHistoryModal({
      workspace: { worktreeId: resolved.workspaceId },
      chatTabId: structuredAgentSessionTabId(chat.chatId),
      initialQuery: '',
      alongside: true
    })
  } else if (chat.origin === 'home') {
    void openWorkspaceHomeChatRow(resolved.agent, chat.chatId, resolved.workspaceId)
  } else {
    openBotSession(resolved.agent, chat.chatId, resolved.workspaceId)
  }
}
