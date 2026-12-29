// Public temp-chat archive entry points: reconcile, restore and scheduled reconciliation.
import type { Bot } from '../../../shared/bot-types'
import { botChatArchiveActive } from '../../../shared/bots/bot-temp-chat-archive'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { createChatOrcaSessionIdResolver } from '../../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { readAgentSessionRecordStore } from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'

export {
  reconcileBotTempChatArchives,
  type BotTempChatArchiveCursor,
  type BotTempChatArchiveOptions,
  type BotTempChatArchiveResult
} from './bot-temp-chat-archive-reconcile'
export {
  createBotTempChatArchiveScheduler,
  scheduleBotTempChatArchiveReconcile,
  whenBotTempChatArchiveSchedulerIdle,
  type BotTempChatArchiveScheduleOptions,
  type BotTempChatArchiveScheduler,
  type BotTempChatArchiveSchedulerOptions
} from './bot-temp-chat-archive-scheduler'
export {
  scheduleBotTempChatArchiveForItems,
  type BotTempChatArchiveItemTrigger
} from './bot-temp-chat-archive-triggers'

/** Restores one archived temp chat; history stays, and only a newer closed item archives it again. */
export async function restoreBotTempChat(
  runtime: OrcaRuntimeService,
  bot: Bot,
  rawChatId: string
): Promise<{ chatId: string; restored: boolean }> {
  const profileStore = runtime.requireStore?.()
  if (
    typeof profileStore?.applyBotChatArchives !== 'function' ||
    typeof profileStore?.getBotLanes !== 'function'
  ) {
    return { chatId: rawChatId, restored: false }
  }
  const records = readAgentSessionRecordStore()
  const conversationRoot = records
    ? createChatOrcaSessionIdResolver(records)
    : (id: string) => runtime.botItems?.chatRootOf?.(id) ?? id
  const chatId = conversationRoot(rawChatId)
  const archive = (profileStore.getBotLanes().archivedChats ?? []).find(
    (entry) =>
      entry.botId === bot.id &&
      (entry.chatId === chatId ||
        entry.chatId === rawChatId ||
        conversationRoot(entry.chatId) === chatId)
  )
  if (!archive || !botChatArchiveActive(archive)) {
    return { chatId: archive?.chatId ?? chatId, restored: false }
  }
  const now = Date.now()
  await profileStore.applyBotChatArchives([
    {
      botId: bot.id,
      chatId: archive.chatId,
      archive: { ...archive, restoredAt: Math.max(now, archive.archivedAt) }
    }
  ])
  runtime.notifyBotsChanged?.({ botIds: [bot.id], kinds: ['chats'] })
  return { chatId: archive.chatId, restored: true }
}
