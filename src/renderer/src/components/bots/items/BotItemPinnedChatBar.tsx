// Compact fixed top bar for the open item's linked chat or lane, kept outside the scroller so
// reading long activity threads never hides the jump back to the originating conversation.
import { useTranslate } from '@/i18n/use-translate'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotItem, BotItemEvent } from '../../../../../shared/bots/bot-items'
import { botItemPinnedPage } from '../../../../../shared/bots/bot-item-pinned-page'
import { useBotLanes } from '../use-bot-lanes'
import type { BotLaneView } from '../../../../../shared/bots/bot-lanes'
import { BotItemMoveLane, botItemLaneMoveOptions } from './BotItemMoveLane'
import { BotItemChatLink } from './BotItemChatLink'
import { BotItemPinnedPageChip } from './BotItemPinnedPageChip'
import type { BotItemFileContext } from './bot-item-file-open'
import {
  botItemChatTarget,
  hasBotItemChatTarget,
  type BotItemChatTarget
} from './bot-item-chat-target'

export type BotItemChatLocation = {
  lanes: readonly BotLaneView[]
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
  return { chat, hasChat, title, fieldLabel, lanes }
}

export function BotItemPinnedChatBar({
  bot,
  chat,
  hasChat,
  title,
  fieldLabel,
  item,
  lastEvent,
  lanes,
  deleted,
  fileContext
}: BotItemChatLocation & {
  bot: Bot
  item: BotItem
  lastEvent?: BotItemEvent
  deleted: boolean
  fileContext?: BotItemFileContext
}): React.JSX.Element | null {
  const t = useTranslate()
  const page = botItemPinnedPage(item.links)
  const hasMove = !deleted && (botItemLaneMoveOptions(bot, item, lanes)?.choices.length ?? 0) > 0
  if (!hasChat && !page && !hasMove) {
    return null
  }
  return (
    <div
      data-bot-item-pinned-chat-bar=""
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border/60 bg-[var(--bot-item-surface,var(--sidebar))] px-[var(--bot-item-gutter,20px)] py-1.5"
    >
      {hasChat ? (
        <>
          <span className="shrink-0 text-xs text-muted-foreground">{fieldLabel}</span>
          <BotItemChatLink
            bot={bot}
            chat={chat}
            title={title}
            appearance="pill"
            className="min-w-20 flex-1"
            ariaLabel={t('bots.items.view.subWhere', 'Item {{number}} · {{chat}}', {
              number: item.number,
              chat: title
            })}
          />
        </>
      ) : null}
      {page ? <BotItemPinnedPageChip bot={bot} page={page} fileContext={fileContext} /> : null}
      {!deleted && (
        <BotItemMoveLane
          key={`${item.uid}:${item.lastEventId}`}
          bot={bot}
          item={item}
          lanes={lanes}
          lastEvent={lastEvent}
        />
      )}
    </div>
  )
}
