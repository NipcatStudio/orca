import { ExternalLink, History, House, Layers, MessageSquare } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Bot } from '../../../../../shared/bot-types'
import { openBotLane, openBotSession } from '../bot-session-open'
import type { BotItemChatTarget } from './bot-item-chat-target'
import { useBotItemLinkOpened } from './bot-item-link-opened'

export function BotItemChatLink({
  bot,
  chat,
  title,
  appearance = 'plain',
  className,
  ariaLabel
}: {
  bot: Bot
  chat: BotItemChatTarget
  title: string
  /** `pill`: the sticky header's clickable stand-in for the item's chat; `plain`: a field row's link. */
  appearance?: 'plain' | 'pill'
  className?: string
  /** Names the item too, where the line around it does not: a pill beside the status, not a "Chat" row. */
  ariaLabel?: string
}): React.JSX.Element {
  const t = useTranslate()
  const onLinkOpened = useBotItemLinkOpened()
  const activeLane = chat.lane?.state === 'active' ? chat.lane : null
  const archivedLane = chat.lane?.state === 'archived'
  const ChatIcon = chat.isHome ? House : chat.lane ? Layers : MessageSquare
  const disabled = !activeLane && !chat.sessionId
  const tooltip =
    archivedLane && chat.sessionId
      ? t('bots.items.laneArchivedFallback', 'Original lane was archived. Opens Home Chat.')
      : chat.gone && chat.sessionId
        ? t('bots.items.chatDeletedFallback', 'Original chat was deleted. Opens Home Chat.')
        : undefined
  const openPrimary = (): void => {
    if (activeLane) {
      void openBotLane(bot, activeLane.id)
    } else if (chat.sessionId) {
      openBotSession(bot, chat.sessionId)
    } else {
      return
    }
    onLinkOpened?.()
  }
  const primary = (
    <button
      type="button"
      disabled={disabled}
      aria-label={ariaLabel}
      title={tooltip}
      className={cn(
        'flex min-w-0 items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none',
        appearance === 'pill'
          ? 'h-5 rounded-full border border-border bg-muted/40 px-2 text-xs text-foreground hover:bg-accent disabled:border-dashed disabled:bg-transparent disabled:text-muted-foreground'
          : 'text-foreground hover:underline disabled:text-muted-foreground',
        !chat.originalChat && className
      )}
      onClick={openPrimary}
    >
      <ChatIcon className="size-3 shrink-0 text-muted-foreground" />
      <span className="truncate">{title}</span>
      {!disabled ? <ExternalLink className="size-3 shrink-0 text-muted-foreground" /> : null}
    </button>
  )
  if (!chat.originalChat || chat.originalChat.gone) {
    return primary
  }
  const original = chat.originalChat
  const originalLabel = t('bots.items.viewOriginalChat', 'View original chat')
  return (
    <span className={cn('inline-flex max-w-full min-w-0 items-center gap-1', className)}>
      {primary}
      <button
        type="button"
        data-original-chat-link=""
        aria-label={originalLabel}
        title={originalLabel}
        className={cn(
          'inline-flex shrink-0 items-center gap-1 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50',
          appearance === 'pill'
            ? 'h-5 rounded-full border border-border/70 px-1.5 text-xs hover:bg-accent'
            : 'text-xs hover:underline'
        )}
        onClick={() => {
          openBotSession(bot, original.sessionId)
          onLinkOpened?.()
        }}
      >
        <History className="size-3 shrink-0" />
        {appearance === 'plain' ? (
          <span>{t('bots.items.originalChat', 'Original chat')}</span>
        ) : null}
      </button>
    </span>
  )
}
