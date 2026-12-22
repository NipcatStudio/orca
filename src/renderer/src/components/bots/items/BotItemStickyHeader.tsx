// One-line item summary pinned over the body once the header's end scrolls past the top: status,
// number, title and live workers; clicking it returns to the top. Its 28px bar is the measured ref
// that keeps scroll-padding below the sticky header for focus and the initial question reveal.
import { useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { motionSafeScrollBehavior } from '@/hooks/theme/usePrefersReducedMotion'
import { formatBotItemNumber, type BotItem } from '../../../../../shared/bots/bot-items'
import { botItemOpenWork } from '../../../../../shared/bots/bot-item-open-work'
import { BotItemStatusIcon } from './BotItemStatusIcon'

export function BotItemStickyHeader({
  item,
  headerRef,
  onJumpToTop
}: {
  item: BotItem
  headerRef?: RefObject<HTMLDivElement | null>
  onJumpToTop?: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const sticky = useRef<HTMLDivElement | null>(null)
  const [scrolledUnder, setScrolledUnder] = useState(false)
  useEffect(() => {
    const scroller = sticky.current?.closest<HTMLDivElement>('[data-bot-item-scroller]')
    const sentinel = scroller?.querySelector<HTMLElement>('[data-bot-item-header-end]')
    if (!scroller || !sentinel || typeof IntersectionObserver === 'undefined') {
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1)
        setScrolledUnder(entry ? !entry.isIntersecting : false)
      },
      { root: scroller }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [])
  const workers = botItemOpenWork(item.links).workers.length
  const backToTop = (): void => {
    if (onJumpToTop) {
      onJumpToTop()
      return
    }
    sticky.current
      ?.closest<HTMLElement>('[data-bot-item-scroller]')
      ?.scrollTo({ top: 0, behavior: motionSafeScrollBehavior() })
  }
  return (
    <div
      ref={sticky}
      data-bot-item-sticky-header=""
      className="pointer-events-none sticky top-0 z-10 h-0"
    >
      <div
        ref={headerRef}
        data-shown={scrolledUnder}
        className="pointer-events-auto flex h-7 w-full items-center border-b border-border/60 bg-[var(--bot-item-surface,var(--sidebar))] px-[var(--bot-item-gutter,20px)] text-xs text-foreground transition-opacity duration-150 ease-out motion-reduce:transition-none data-[shown=false]:pointer-events-none data-[shown=false]:opacity-0"
      >
        <button
          type="button"
          data-shown={scrolledUnder}
          inert={!scrolledUnder}
          aria-hidden={!scrolledUnder || undefined}
          title={t('bots.items.view.jumpToTop', 'Back to top')}
          onClick={backToTop}
          className="flex h-full w-full min-w-0 items-center gap-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <BotItemStatusIcon status={item.status} />
          <span className="shrink-0 font-normal tabular-nums text-muted-foreground">
            {formatBotItemNumber(item.number)}
          </span>
          <span className="min-w-0 flex-1 truncate text-left font-medium">{item.title}</span>
          {workers > 0 ? (
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {t('bots.items.view.workersRunning', '{{count}} running', { count: workers })}
            </span>
          ) : null}
        </button>
      </div>
    </div>
  )
}
