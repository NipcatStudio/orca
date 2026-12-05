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
  item: Pick<BotItem, 'chat' | 'lane'>,
  lanes?: readonly BotLaneView[]
): BotItemChatTarget {
  const gone = item.chat.gone === true
  if (!item.lane) {
    const sessionId = gone ? (bot.chatSessionId ?? null) : item.chat.id
    return {
      sessionId,
      isHome: item.chat.kind === 'home' || (gone && Boolean(bot.chatSessionId)),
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
    archived ||
    ((currentChatId !== null || currentSessionId !== null) &&
      item.chat.id !== currentChatId &&
      item.chat.id !== currentSessionId)
  const originalChat =
    !gone && movedPastOriginal
      ? {
          sessionId: item.chat.id,
          title: item.chat.title,
          isHome: item.chat.kind === 'home',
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
    sessionId:
      currentSessionId ?? currentChatId ?? (gone ? (bot.chatSessionId ?? null) : item.chat.id),
    isHome: item.lane.slug === 'home',
    gone: false,
    lane,
    ...(originalChat ? { originalChat } : {})
  }
}
