// The item's pinned page pill: its newest local page file or page link, opened in Orca's own browser
// tab whatever the link setting says, right beside the chat and lane pills in the top bar.
import { ExternalLink, Globe, LayoutDashboard } from 'lucide-react'
import { openAppHttpLink } from '@/lib/browser/navigation/app-http-link-open'
import { cn } from '@/lib/class-names'
import type { BotItemPinnedPage } from '../../../../../shared/bots/bot-item-pinned-page'
import { handleBotItemFileLinkClick, type BotItemFileContext } from './bot-item-file-open'
import { useBotItemLinkOpened } from './bot-item-link-opened'

export function BotItemPinnedPageChip({
  page,
  fileContext,
  className
}: {
  page: BotItemPinnedPage
  fileContext: BotItemFileContext | undefined
  className?: string
}): React.JSX.Element {
  const onLinkOpened = useBotItemLinkOpened()
  const disabled = page.kind === 'file' && !fileContext
  const Icon = page.kind === 'file' ? LayoutDashboard : Globe
  const open = (event: React.MouseEvent<HTMLButtonElement>): void => {
    if (page.kind === 'file') {
      if (
        fileContext &&
        handleBotItemFileLinkClick(page.path, fileContext, event, null, {
          explicitDestination: 'orca-browser'
        })
      ) {
        onLinkOpened?.()
      }
      return
    }
    if (openAppHttpLink(page.url, { event, destination: 'orca' }) !== 'none') {
      onLinkOpened?.()
    }
  }
  return (
    <button
      type="button"
      data-bot-item-pinned-page=""
      title={page.tip}
      disabled={disabled}
      onClick={open}
      className={cn(
        'flex h-6 max-w-40 min-w-0 shrink-0 items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2 text-xs text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default disabled:border-dashed disabled:bg-transparent disabled:text-muted-foreground disabled:hover:bg-transparent',
        className
      )}
    >
      <Icon className="size-3 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{page.label}</span>
      <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
    </button>
  )
}
