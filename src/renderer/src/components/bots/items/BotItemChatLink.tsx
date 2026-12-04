import { ExternalLink, House, MessageSquare } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Bot } from '../../../../../shared/bot-types'
import { openBotSession } from '../bot-session-open'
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
  const ChatIcon = chat.isHome ? House : MessageSquare
  return (
    <button
      type="button"
      disabled={!chat.sessionId}
      aria-label={ariaLabel}
      title={
        chat.gone && chat.sessionId
          ? t('bots.items.chatDeletedFallback', 'Original chat was deleted. Opens Home Chat.')
          : undefined
      }
      className={cn(
        'flex min-w-0 items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none',
        appearance === 'pill'
          ? 'h-5 rounded-full border border-border bg-muted/40 px-2 text-xs text-foreground hover:bg-accent disabled:border-dashed disabled:bg-transparent disabled:text-muted-foreground'
          : 'text-foreground hover:underline disabled:text-muted-foreground',
        className
      )}
      onClick={() => {
        if (!chat.sessionId) {
          return
        }
        openBotSession(bot, chat.sessionId)
        onLinkOpened?.()
      }}
    >
      <ChatIcon className="size-3 shrink-0 text-muted-foreground" />
      <span className="truncate">{title}</span>
      {chat.sessionId ? <ExternalLink className="size-3 shrink-0 text-muted-foreground" /> : null}
    </button>
  )
}
