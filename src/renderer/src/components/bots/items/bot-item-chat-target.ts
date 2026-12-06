import type { Bot } from '../../../../../shared/bot-types'
import type { BotItem } from '../../../../../shared/bots/bot-items'
import type { BotLaneState, BotLaneView } from '../../../../../shared/bots/bot-lanes'

export type BotItemChatLaneTarget = {
  id: string
  slug: string
  name: string
  state: BotLaneState
  currentChatId: string | null
  currentSessionId: string | null
}

export type BotItemChatTarget = {
  sessionId: string | null
  isHome: boolean
  gone: boolean
  lane?: BotItemChatLaneTarget
  originalChat?: {
    sessionId: string
    title: string | null
    isHome: boolean
    gone: boolean
  }
}

/** Chat or lane target an item's link opens: its active lane's current session when assigned to a lane,
 *  else its own chat (falling back to Home Chat once deleted), plus historical provenance when reset. */
export function botItemChatTarget(
  bot: Pick<Bot, 'chatSessionId'>,
  item: Pick<BotItem, 'lane'> & { chat?: BotItem['chat'] | null },
  lanes?: readonly BotLaneView[]
): BotItemChatTarget {
  const rawChat = item.chat ?? null
  const chatId = rawChat?.id?.trim() || null
  const gone = rawChat?.gone === true
  if (!item.lane) {
    if (!chatId && !gone) {
      return { sessionId: null, isHome: false, gone: false }
    }
    const sessionId = gone ? (bot.chatSessionId ?? null) : chatId
    return {
      sessionId,
      isHome: rawChat?.kind === 'home' || (gone && Boolean(bot.chatSessionId)),
      gone
    }
  }
  const live = lanes?.find((entry) => entry.id === item.lane?.id)
  const state = live?.state ?? item.lane.state
  const name = live?.name ?? item.lane.name
  const currentChatId = live?.currentChatId ?? null
  const currentSessionId = live?.currentSessionId ?? null
  const archived = state === 'archived'
  const lane: BotItemChatLaneTarget = {
    id: item.lane.id,
    slug: item.lane.slug,
    name,
    state,
    currentChatId,
    currentSessionId
  }
  const movedPastOriginal =
    chatId !== null &&
    (archived ||
      ((currentChatId !== null || currentSessionId !== null) &&
        chatId !== currentChatId &&
        chatId !== currentSessionId))
  const originalChat =
    !gone && movedPastOriginal && chatId !== null
      ? {
          sessionId: chatId,
          title: rawChat?.title ?? null,
          isHome: rawChat?.kind === 'home',
          gone: false
        }
      : undefined
  if (archived) {
    return {
      sessionId: bot.chatSessionId ?? null,
      isHome: Boolean(bot.chatSessionId),
      gone: true,
      lane,
      ...(originalChat ? { originalChat } : {})
    }
  }
  return {
    sessionId: currentSessionId ?? currentChatId ?? (gone ? (bot.chatSessionId ?? null) : chatId),
    isHome: item.lane.slug === 'home',
    gone: false,
    lane,
    ...(originalChat ? { originalChat } : {})
  }
}

/** Whether an item has any linked chat or lane (including a deleted/archived reference to surface). */
export function hasBotItemChatTarget(chat: BotItemChatTarget): boolean {
  return Boolean(
    chat.lane || chat.sessionId || chat.gone || (chat.originalChat && !chat.originalChat.gone)
  )
}
