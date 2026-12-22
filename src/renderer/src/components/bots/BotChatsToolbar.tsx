import { useCallback, useState } from 'react'
import { MessageSquarePlus, Plus, Search, X } from 'lucide-react'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import { cn } from '@/lib/class-names'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useMeasuredWidth } from '@/components/right-sidebar/layout/right-sidebar-measured-width'
import { useTranslate } from '@/i18n/use-translate'
import type { Bot } from '#shared/bot-types'
import { BotPanelHeader } from './panel/BotPanelHeader'
import { useBotNeedsYouCount, useBotNow } from './needs-you/use-bot-now'
import { updateBotReporting } from './settings-view/bot-update-reporting'
import { useBotPictureSetting } from '../settings/bots/use-bot-picture-setting'
import { BotChatsPersonFilter } from './chats/BotChatsPersonFilter'
import { useBotNewChatLaunch } from './chats/use-bot-new-chat-launch'
import type { BotPersonPickLabelled } from './access/BotPersonPickItems'
import type { BotChatPersonPick } from '#shared/bots/chats/bot-chat-people'

function OfflineHeader({ bot }: { bot: Bot }): React.JSX.Element {
  const now = useBotNow(bot)
  const needsYou = useBotNeedsYouCount(bot, now)
  const picture = useBotPictureSetting(bot, (updates) => updateBotReporting(bot, updates))
  return (
    <BotPanelHeader bot={bot} now={{ needsYou, working: now.working }} picture={picture} offline />
  )
}

export function BotChatsToolbar({
  bot,
  workspaceId,
  offline,
  onNewLane,
  input,
  query,
  changeQuery,
  clearSearch,
  pending,
  searchLabel,
  entries,
  pick,
  onPick
}: {
  bot: Bot
  workspaceId?: string
  offline: boolean
  onNewLane: () => void
  input: React.RefObject<HTMLInputElement | null>
  query: string
  changeQuery: (text: string) => void
  clearSearch: () => void
  pending: boolean
  searchLabel: string
  entries: readonly BotPersonPickLabelled[] | null
  pick: BotChatPersonPick
  onPick: (next: BotChatPersonPick) => void
}): React.JSX.Element {
  const t = useTranslate()
  const { startSideChat } = useBotNewChatLaunch(bot, workspaceId)
  const [compact, setCompact] = useState(false)
  const searchField = useMeasuredWidth(
    useCallback((width) => setCompact(width !== null && width < 220), [])
  )
  const clearLabel = t('bots.search.clear', 'Clear search')
  return (
    <>
      {offline ? (
        <div className="px-2 pb-2">
          <OfflineHeader bot={bot} />
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-1.5 px-2.5 pb-1.5">
        <div className="text-xs font-semibold text-foreground truncate">{bot.name}</div>
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" variant="ghost" size="xs" disabled={offline} onClick={onNewLane}>
            <Plus />
            <span>{t('bots.lanes.new', 'New lane')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={offline}
            onClick={() => startSideChat(bot.agent)}
          >
            <MessageSquarePlus />
            <span>{t('bots.lanes.tempChat', 'Temp chat')}</span>
          </Button>
        </div>
      </div>
      <div className="shrink-0 px-2.5 pb-2">
        <div ref={searchField} className="relative min-w-0">
          <span className="pointer-events-none absolute top-1/2 left-2.5 flex size-3.5 -translate-y-1/2 text-muted-foreground">
            <Search
              className={cn(
                'size-3.5',
                pending && 'opacity-0 transition-opacity delay-200 duration-0'
              )}
            />
            {pending ? (
              <span className="absolute inline-flex transition-opacity delay-200 duration-0 starting:opacity-0">
                <LoadingSpinner className="size-3.5" />
              </span>
            ) : null}
          </span>
          <Input
            ref={input}
            type="search"
            variant="sidebarSearch"
            className="[&::-webkit-search-cancel-button]:hidden"
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query && !isImeOwnedKeyboardEvent(event)) {
                event.preventDefault()
                event.stopPropagation()
                clearSearch()
              }
            }}
            placeholder={compact ? t('common.search', 'Search') : searchLabel}
            aria-label={searchLabel}
            density="compact"
            inset="leadingIcon"
            adornment={entries && query ? 'shortcutStatic' : entries || query ? 'trailing' : 'none'}
            disabled={offline}
          />
          {query ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="muted-field-icon"
                  size="icon-xs"
                  aria-label={clearLabel}
                  className={cn(
                    'absolute top-1/2 size-5.5 -translate-y-1/2',
                    entries ? 'right-6' : 'right-0.5'
                  )}
                  onClick={clearSearch}
                >
                  <X className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{clearLabel}</TooltipContent>
            </Tooltip>
          ) : null}
          {entries ? <BotChatsPersonFilter entries={entries} pick={pick} onPick={onPick} /> : null}
        </div>
      </div>
    </>
  )
}
