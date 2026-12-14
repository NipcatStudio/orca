// One-line item summary pinned over the body once its header scrolls off: status, number, title and
// live workers; clicking it returns to the top. The sentinel keeps the zero-height box at the scroller top.
import { useTranslate } from '@/i18n/use-translate'
import { useScrolledUnder } from '@/lib/list-interaction/use-scrolled-under'
import { formatBotItemNumber, type BotItem } from '../../../../../shared/bots/bot-items'
import { botItemOpenWork } from '../../../../../shared/bots/bot-item-open-work'
import { BotItemStatusIcon } from './BotItemStatusIcon'

export function BotItemStickyHeader({ item }: { item: BotItem }): React.JSX.Element {
  const t = useTranslate()
  const [sentinel, scrolledUnder] = useScrolledUnder()
  const workers = botItemOpenWork(item.links).workers.length
  const backToTop = (): void => {
    sentinel.current?.parentElement?.scrollTo({ top: 0, behavior: 'smooth' })
  }
  return (
    <>
      <div
        ref={sentinel}
        aria-hidden
        className="pointer-events-none invisible absolute inset-x-0 top-0 h-0"
      />
      <div data-bot-item-sticky-header="" className="pointer-events-none sticky top-0 z-10 h-0">
        <button
          type="button"
          data-shown={scrolledUnder}
          inert={!scrolledUnder}
          aria-hidden={!scrolledUnder || undefined}
          title={t('bots.items.view.jumpToTop', 'Back to top')}
          onClick={backToTop}
          className="pointer-events-auto flex h-7 w-full items-center gap-1.5 border-b border-border/60 bg-[var(--bot-item-surface,var(--sidebar))] px-[var(--bot-item-gutter,20px)] text-xs text-foreground outline-none transition-opacity duration-150 ease-out focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none data-[shown=false]:pointer-events-none data-[shown=false]:opacity-0"
        >
          <BotItemStatusIcon status={item.status} />
          <span className="shrink-0 font-normal tabular-nums text-muted-foreground">
            {formatBotItemNumber(item.number)}
          </span>
          <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
          {workers > 0 ? (
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {t('bots.items.view.workersRunning', '{{count}} running', { count: workers })}
            </span>
          ) : null}
        </button>
      </div>
    </>
  )
}
