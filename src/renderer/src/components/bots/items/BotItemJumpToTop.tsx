// The item's return-to-top glass circle, mirroring jump-to-latest above it: shown once the reader is
// 300px down, and it stays shown when jump-to-latest is hidden at the bottom of the thread.
import { ArrowUp } from 'lucide-react'
import { useEffect, useState, type RefObject } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import { motionSafeScrollBehavior } from '@/hooks/theme/usePrefersReducedMotion'
import { NativeChatJumpToLatest } from '../../native-chat/viewport/scroll/NativeChatJumpToLatest'
import { NATIVE_CHAT_JUMP_CIRCLE_CLASS } from '../../native-chat/viewport/scroll/native-chat-jump-circle'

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
    scrollerRef.current?.scrollTo({ top: 0, behavior: motionSafeScrollBehavior() })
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
          className={`absolute bottom-[calc(var(--spacing)*3+2.5rem)] ${NATIVE_CHAT_JUMP_CIRCLE_CLASS}`}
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
