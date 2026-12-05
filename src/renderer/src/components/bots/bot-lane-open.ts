import { activateAiVaultStructuredSession } from '@/lib/agent-session/open/activate-ai-vault-structured-session'
import { cancelPendingBotThreadOpen } from '@/lib/agent-session/open/bot-thread-open-lifecycle'
import { targetBotChatLatest } from '@/lib/agent-session/open/bot-link-item-target'
import { cancelPendingChatOpen } from '@/lib/agent-session/open/chat-open-intent'
import { readHostBots } from '@/lib/bot-catalog-snapshot'
import { refreshBotHost } from '@/lib/bot-host-refresh'
import type { BotRef } from '@/lib/bot-hosts'
import { useAppStore } from '@/store'
import {
  setWorktreeNavBotLaneActivator,
  suppressWorktreeVisit
} from '@/store/slices/ui/workspace-navigation-bot-lane'
import { requestNativeChatComposerFocus } from '@/components/native-chat/composer/focus/native-chat-composer-focus-intent'
import type { Bot } from '../../../../shared/bot-types'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import {
  clickBotOpen,
  markBotChatSeen,
  openBotChatTab,
  shownBotChatTab,
  type BotHome
} from './bot-chat-tab-open'
import { botLanesLastRead, readBotLanesFresh, resetBotLaneRpc } from './use-bot-lanes'
import { resolveWorkspaceAction } from './workspace-agent-target'

/**
 * Opens a bot's lane on its current live session (lazily starting one when `currentSessionId` is null),
 * preserving server-home admission, pending-navigation cancellation, and `bot-lane` history stepping.
 */
export async function openBotLane(
  bot: Bot | (BotHome & BotRef),
  laneId: string,
  options?: { workspaceId?: string; fromHistory?: boolean }
): Promise<boolean> {
  const intent = clickBotOpen()
  const state = useAppStore.getState()
  if (!options?.fromHistory && !state.isNavigatingHistory) {
    state.recordViewVisit({
      kind: 'bot-lane',
      hostId: bot.hostId,
      botId: bot.id,
      laneId
    })
  }
  const resolved =
    options?.workspaceId && 'name' in bot ? resolveWorkspaceAction(bot, options.workspaceId) : null
  const teammate = resolved?.isOwnWorkspace === false ? resolved : null
  const agent = resolved?.agent ?? bot
  const targetWorkspaceId = resolved?.workspaceId ?? folderWorkspaceKey(agent.folderWorkspaceId)

  try {
    const lanes = await readBotLanesFresh(agent).catch(() => botLanesLastRead(agent) ?? [])
    if (intent.moved()) {
      return false
    }
    const lane = lanes.find((entry) => entry.id === laneId)
    if (!lane) {
      return false
    }
    let sessionId: string | null = lane.currentSessionId ?? lane.currentChatId ?? null
    if (!sessionId && lane.state !== 'archived') {
      const ensured = await resetBotLaneRpc(agent, lane.slug, { onlyIfGone: true })
      sessionId = ensured.currentSessionId ?? ensured.currentChatId ?? null
      if (intent.moved()) {
        return false
      }
    }
    if (!sessionId) {
      return false
    }
    const shown = shownBotChatTab(targetWorkspaceId, sessionId)
    if (shown) {
      intent.stop()
      cancelPendingBotThreadOpen()
      cancelPendingChatOpen()
      targetBotChatLatest(sessionId)
      requestNativeChatComposerFocus(shown.id, { revealDraft: true })
      return true
    }
    const unsuppress = suppressWorktreeVisit(targetWorkspaceId)
    try {
      if (!teammate) {
        const opened = await openBotChatTab(agent, sessionId, intent)
        if (opened) {
          await markBotChatSeen(agent, [sessionId])
        }
        return opened
      }
      intent.stop()
      if (!teammate.target) {
        return false
      }
      return await activateAiVaultStructuredSession(
        { structuredSession: { sessionId, workspaceId: teammate.workspaceId } },
        undefined,
        teammate.activationTarget
      )
    } finally {
      unsuppress()
    }
  } finally {
    intent.stop()
  }
}

setWorktreeNavBotLaneActivator((entry) => {
  const find = (): Bot | undefined =>
    readHostBots(entry.hostId).find((candidate) => candidate.id === entry.botId)
  const run = async (): Promise<void> => {
    let bot = find()
    if (!bot) {
      await refreshBotHost(entry.hostId).catch(() => undefined)
      bot = find()
    }
    if (bot) {
      await openBotLane(bot, entry.laneId, { fromHistory: true })
    }
  }
  void run()
})
