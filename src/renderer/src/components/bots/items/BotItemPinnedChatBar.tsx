// Compact fixed top bar for the open item's linked chat or lane, kept outside the scroller so
// reading long activity threads never hides the jump back to the originating conversation.
import { useTranslate } from '@/i18n/use-translate'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotItem } from '../../../../../shared/bots/bot-items'
import { useBotLanes } from '../use-bot-lanes'
import { BotItemChatLink } from './BotItemChatLink'
import {
  botItemChatTarget,
  hasBotItemChatTarget,
  type BotItemChatTarget
} from './bot-item-chat-target'

export type BotItemChatLocation = {
  chat: BotItemChatTarget
  hasChat: boolean
  title: string
  fieldLabel: string
}

export function useBotItemChatLocation(
  bot: Bot,
  item: Pick<BotItem, 'lane'> & { chat?: BotItem['chat'] | null },
  fallbackChatTitle?: string
): BotItemChatLocation {
  const t = useTranslate()
  const { lanes } = useBotLanes(bot, false)
  const chat = botItemChatTarget(bot, item, lanes)
  const hasChat = hasBotItemChatTarget(chat)
  const title = chat.lane
    ? chat.lane.name
    : chat.isHome
      ? t('bots.items.homeChat', 'Home Chat')
      : (fallbackChatTitle ?? item.chat?.title ?? t('bots.items.chatFallback', 'Chat'))
  const fieldLabel = chat.lane
    ? t('bots.items.field.lane', 'Lane')
    : t('bots.items.field.chat', 'Chat')
  return { chat, hasChat, title, fieldLabel }
}

export function BotItemPinnedChatBar({
  bot,
  chat,
  hasChat,
  title,
  fieldLabel,
  itemNumber
}: BotItemChatLocation & {
  bot: Bot
  itemNumber: number
}): React.JSX.Element | null {
  const t = useTranslate()
  if (!hasChat) {
    return null
  }
  return (
    <div
      data-bot-item-pinned-chat-bar=""
      className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-[var(--bot-item-surface,var(--sidebar))] px-[var(--bot-item-gutter,20px)] py-1.5"
    >
      <span className="shrink-0 text-xs text-muted-foreground">{fieldLabel}</span>
      <BotItemChatLink
        bot={bot}
        chat={chat}
        title={title}
        appearance="pill"
        className="min-w-0"
        ariaLabel={t('bots.items.view.subWhere', 'Item {{number}} · {{chat}}', {
          number: itemNumber,
          chat: title
        })}
      />
    </div>
  )
}
