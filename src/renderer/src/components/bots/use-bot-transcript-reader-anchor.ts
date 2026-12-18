import { useCallback, useEffect, useRef, type RefObject } from 'react'

type Anchor = { node: Element; top: number }

/** Long fallback for a scroll that never starts producing scroll events. */
const SMOOTH_SCROLL_START_TIMEOUT_MS = 800
/** A smooth scroll whose scroll events go quiet for this long is treated as finished. */
const SMOOTH_SCROLL_SETTLE_MS = 300

function startWithRelease(start: () => void, onRelease?: () => void): void {
  try {
    start()
  } finally {
    onRelease?.()
  }
}

/** The first row the viewport's top edge crosses or sits above, descending into partly hidden rows. */
function topRow(scroller: HTMLElement, content: HTMLElement): Element {
  const edge = scroller.getBoundingClientRect().top
  let node: Element = content
  for (;;) {
    const next = [...node.children].find((child) => child.getBoundingClientRect().bottom > edge)
    if (!next) {
      return node
    }
    if (next.getBoundingClientRect().top >= edge || next.children.length === 0) {
      return next
    }
    node = next
  }
}

/** Keeps a reader who left the end on the row they were reading while content above it changes
 * (earlier activity loads, an image or card grows): the scroller opts out of browser anchoring. */
export function useBotTranscriptReaderAnchor({
  scrollRef,
  contentRef,
  readerAtEnd,
  scrollTo,
  enabled = true
}: {
  scrollRef: RefObject<HTMLElement | null>
  contentRef: RefObject<HTMLElement | null>
  readerAtEnd: () => boolean
  scrollTo: (offset: number) => void
  enabled?: boolean
}): {
  record: () => void
  /** Runs a scroll-to-top without anchor compensation: writing scrollTop would cancel it. */
  holdScrollToTop: (start: () => void, onRelease?: () => void) => void
} {
  const anchor = useRef<Anchor | null>(null)
  const holding = useRef(false)
  const stopHold = useRef<(() => void) | null>(null)
  const onReleaseRef = useRef<(() => void) | null>(null)
  const record = useCallback(() => {
    if (!enabled) {
      anchor.current = null
      return
    }
    const scroller = scrollRef.current
    const content = contentRef.current
    if (!scroller || !content || scroller.clientHeight === 0) {
      anchor.current = null
      return
    }
    const node = topRow(scroller, content)
    anchor.current = { node, top: node.getBoundingClientRect().top }
  }, [contentRef, enabled, scrollRef])
  const endHold = useCallback(
    (restore: boolean) => {
      stopHold.current?.()
      stopHold.current = null
      holding.current = false
      const onRelease = onReleaseRef.current
      onReleaseRef.current = null
      onRelease?.()
      if (restore) {
        record()
      }
    },
    [record]
  )
  const holdScrollToTop = useCallback(
    (start: () => void, onRelease?: () => void) => {
      endHold(false)
      const scroller = scrollRef.current
      if (!scroller) {
        startWithRelease(start, onRelease)
        return
      }
      holding.current = true
      onReleaseRef.current = onRelease ?? null
      let idle = 0
      const listeners: { type: string; handler: (event: Event) => void; capture: boolean }[] = []
      const listen = (type: string, handler: (event: Event) => void, capture: boolean): void => {
        scroller.addEventListener(
          type,
          handler,
          capture ? { capture: true, passive: true } : { passive: true }
        )
        listeners.push({ type, handler, capture })
      }
      const release = (): void => {
        if (holding.current) {
          endHold(true)
        }
      }
      const armIdle = (delay: number): void => {
        window.clearTimeout(idle)
        idle = window.setTimeout(release, delay)
      }
      const onScroll = (event: Event): void => {
        if (event.target !== scroller) {
          return
        }
        if (scroller.scrollTop <= 0) {
          release()
          return
        }
        armIdle(SMOOTH_SCROLL_SETTLE_MS)
      }
      const onScrollEnd = (event: Event): void => {
        if (event.target === scroller) {
          release()
        }
      }
      listen('scroll', onScroll, false)
      listen('scrollend', onScrollEnd, false)
      listen('wheel', release, true)
      listen('touchstart', release, true)
      listen('keydown', release, true)
      listen('pointerdown', release, true)
      armIdle(SMOOTH_SCROLL_START_TIMEOUT_MS)
      stopHold.current = () => {
        window.clearTimeout(idle)
        for (const { type, handler, capture } of listeners) {
          scroller.removeEventListener(type, handler, capture ? { capture: true } : undefined)
        }
      }
      try {
        start()
      } catch (error) {
        endHold(false)
        throw error
      }
      if (scroller.scrollTop <= 0) {
        release()
      }
    },
    [endHold, scrollRef]
  )
  useEffect(() => () => endHold(false), [endHold])
  useEffect(() => {
    if (!enabled) {
      return
    }
    const scroller = scrollRef.current
    const content = contentRef.current
    if (!scroller || !content || typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(() => {
      const held = anchor.current
      if (!holding.current && held && held.node.isConnected && !readerAtEnd()) {
        const moved = held.node.getBoundingClientRect().top - held.top
        if (moved !== 0) {
          scrollTo(scroller.scrollTop + moved)
        }
      }
      record()
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [contentRef, enabled, readerAtEnd, record, scrollRef, scrollTo])
  return { record, holdScrollToTop }
}
