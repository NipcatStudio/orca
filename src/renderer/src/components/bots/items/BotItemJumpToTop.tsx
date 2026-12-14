// The item's return-to-top glass circle, mirroring jump-to-latest above it: shown once the reader is
// 300px down, and it stays shown when jump-to-latest is hidden at the bottom of the thread.
import { ArrowUp } from 'lucide-react'
import { useEffect, useState, type RefObject } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { NativeChatJumpToLatest } from '../../native-chat/viewport/scroll/NativeChatJumpToLatest'

const SHOW_ABOVE = 300

/** Keeps focus where the reader was typing: a pointer press never moves it here. */
function keepFocus(event: React.MouseEvent): void {
  event.preventDefault()
}

export function BotItemJumpToTop({
  scrollerRef
}: {
  scrollerRef: RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const t = useTranslate()
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) {
      return
    }
    const update = (): void => setVisible(scroller.scrollTop > SHOW_ABOVE)
    update()
    scroller.addEventListener('scroll', update, { passive: true })
    return () => scroller.removeEventListener('scroll', update)
  }, [scrollerRef])
  const name = t('bots.items.view.jumpToTop', 'Back to top')
  const jump = (): void => {
    scrollerRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={name}
          data-shown={visible}
          data-bot-item-jump-top=""
          inert={!visible}
          aria-hidden={!visible || undefined}
          onMouseDown={keepFocus}
          onClick={jump}
          className="absolute bottom-[calc(var(--spacing)*3+2.5rem)] left-1/2 flex size-8 -translate-x-1/2 items-center justify-center rounded-full border border-chat-composer-border bg-popover/80 text-popover-foreground shadow-sm backdrop-blur-md transition-[opacity,translate,background-color] duration-150 ease-out hover:bg-popover/95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none dark:border-white/18 dark:bg-secondary/95 dark:hover:bg-accent [[data-worker-dock-cramped]_&]:invisible data-[shown=false]:pointer-events-none data-[shown=false]:translate-y-1 data-[shown=false]:opacity-0"
        >
          <ArrowUp className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={4}>
        {name}
      </TooltipContent>
    </Tooltip>
  )
}

/** Both jump circles the item pans over its bottom edge: latest, and the symmetric top button. */
export function BotItemJumps({
  scroller,
  show,
  jump
}: {
  scroller: RefObject<HTMLDivElement | null>
  show: boolean
  jump: () => void
}): React.JSX.Element {
  return (
    <>
      <NativeChatJumpToLatest visible={show} onJump={jump} />
      <BotItemJumpToTop scrollerRef={scroller} />
    </>
  )
}
