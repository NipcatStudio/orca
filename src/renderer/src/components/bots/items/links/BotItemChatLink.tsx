import { useEffect, useRef } from 'react'
import { ExternalLink, History, House, MessageSquare } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Bot } from '../../../../../../shared/bot-types'
import type { BotItem } from '../../../../../../shared/bots/items/bot-items'
import { openBotLane, openBotSession } from '../../chats/bot-session-open'
import { BotLaneIcon } from '../../bot-lane-icon'
import { openBotItemChat } from '../opening/bot-item-chat-open'
import type { BotItemChatTarget } from '../opening/bot-item-chat-target'
import { useBotItemLinkOpened } from './bot-item-link-opened'

export function BotItemChatLink({
  bot,
  item,
  chat,
  title,
  appearance = 'plain',
  className,
  ariaLabel
}: {
  bot: Bot
  item: Pick<BotItem, 'uid' | 'chat'>
  chat: BotItemChatTarget
  title: string
  /** `pill`: the pinned top bar's clickable jump target for the item's chat or lane; `plain`: an inline field link. */
  appearance?: 'plain' | 'pill'
  className?: string
  /** Names the item too, where the line around it does not. */
  ariaLabel?: string
}): React.JSX.Element {
  const t = useTranslate()
  const onLinkOpened = useBotItemLinkOpened()
  const opening = useRef<AbortController | null>(null)
  useEffect(() => () => opening.current?.abort(), [item.uid])
  const activeLane = chat.lane?.state === 'active' ? chat.lane : null
  const archivedLane = chat.lane?.state === 'archived'
  const ChatIcon = chat.isHome ? House : chat.lane ? BotLaneIcon : MessageSquare
  const disabled = !activeLane && !chat.sessionId
  const tooltip =
    archivedLane && chat.sessionId
      ? t('bots.items.laneArchivedFallback', 'Original lane was archived. Opens Home Chat.')
      : archivedLane
        ? t('bots.items.laneArchivedUnavailable', 'Original lane was archived.')
        : chat.gone && chat.sessionId
          ? t('bots.items.chatDeletedFallback', 'Original chat was deleted. Opens Home Chat.')
          : chat.gone
            ? t('bots.items.chatDeletedUnavailable', 'Original chat was deleted.')
            : title
  const openPrimary = (): void => {
    if (activeLane) {
      void openBotLane(bot, activeLane.id)
      onLinkOpened?.()
      return
    }
    if (!chat.sessionId) {
      return
    }
    const controller = new AbortController()
    opening.current = controller
    void openBotItemChat(bot, item, chat.sessionId, controller.signal, onLinkOpened)
  }
  const primary = (
    <button
      type="button"
      disabled={disabled}
      aria-label={ariaLabel}
      title={tooltip}
      className={cn(
        'flex max-w-full min-w-0 items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        appearance === 'pill'
          ? 'h-6 w-fit rounded-full border border-border bg-muted/40 px-2 text-xs text-foreground hover:bg-accent disabled:cursor-default disabled:border-dashed disabled:bg-transparent disabled:text-muted-foreground disabled:hover:bg-transparent'
          : 'text-foreground hover:underline disabled:cursor-default disabled:text-muted-foreground disabled:hover:no-underline',
        (appearance === 'pill' || !chat.originalChat || chat.originalChat.gone) && className
      )}
      onClick={openPrimary}
    >
      <ChatIcon className="size-3 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{title}</span>
      {!disabled ? (
        <ExternalLink className="size-3 shrink-0 text-muted-foreground @max-xs/pins:hidden" />
      ) : null}
    </button>
  )
  if (!chat.originalChat || chat.originalChat.gone) {
    return primary
  }
  return (
    <span
      className={
        appearance === 'pill'
          ? 'contents'
          : cn('inline-flex max-w-full min-w-0 items-center gap-1', className)
      }
    >
      {primary}
      <BotItemOriginalChatLink bot={bot} original={chat.originalChat} appearance={appearance} />
    </span>
  )
}

export function BotItemOriginalChatLink({
  bot,
  original,
  appearance = 'plain'
}: {
  bot: Bot
  original: NonNullable<BotItemChatTarget['originalChat']>
  appearance?: 'plain' | 'pill'
}): React.JSX.Element {
  const t = useTranslate()
  const onLinkOpened = useBotItemLinkOpened()
  const originalLabel = t('bots.items.viewOriginalChat', 'View original chat')
  const originalTooltip = original.title
    ? t('bots.items.viewOriginalChatNamed', 'View original chat: {{title}}', {
        title: original.title
      })
    : originalLabel
  return (
    <button
      type="button"
      data-original-chat-link=""
      aria-label={originalLabel}
      title={originalTooltip}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50',
        appearance === 'pill'
          ? 'h-6 rounded-full border border-border/70 bg-muted/20 px-2 text-xs whitespace-nowrap hover:bg-accent @max-md/pins:px-1.5'
          : 'text-xs hover:underline'
      )}
      onClick={() => {
        openBotSession(bot, original.sessionId)
        onLinkOpened?.()
      }}
    >
      <History className="size-3 shrink-0" />
      <span className={appearance === 'pill' ? '@max-md/pins:hidden' : undefined}>
        {t('bots.items.originalChat', 'Original chat')}
      </span>
    </button>
  )
}
