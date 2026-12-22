// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useCallback, useEffect, useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useBotTranscriptReaderAnchor } from './chats/use-bot-transcript-reader-anchor'
import { useBotTranscriptFollow } from './chats/use-bot-transcript-follow'

type ResizeCallback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => void
const resizeObservers = new Set<ResizeCallback>()

class FakeResizeObserver {
  private readonly callback: ResizeCallback
  constructor(callback: ResizeCallback) {
    this.callback = callback
  }
  observe(): void {
    resizeObservers.add(this.callback)
  }
  unobserve(): void {}
  disconnect(): void {
    resizeObservers.delete(this.callback)
  }
}

function nudgeResize(): void {
  act(() => {
    for (const callback of resizeObservers) {
      callback([], null as unknown as ResizeObserver)
    }
  })
}

function rect(top: number, bottom: number): DOMRect {
  return {
    top,
    bottom,
    left: 0,
    right: 0,
    width: 0,
    height: bottom - top,
    x: 0,
    y: top,
    toJSON: () => ({})
  } as DOMRect
}

function place(element: HTMLElement, top: number, bottom: number): void {
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect(top, bottom)
  })
}

function setScrollerGeometry(
  scroller: HTMLElement,
  geometry: { scrollTop: number; scrollHeight: number; clientHeight: number }
): void {
  Object.defineProperties(scroller, {
    scrollTop: { value: geometry.scrollTop, writable: true, configurable: true },
    scrollHeight: { value: geometry.scrollHeight, writable: true, configurable: true },
    clientHeight: { value: geometry.clientHeight, writable: true, configurable: true }
  })
}

type AnchorApi = {
  record: () => void
  holdScrollToTop: (start: () => void, onRelease?: () => void) => void
}

function AnchorHarness({
  scrollTo,
  api
}: {
  scrollTo: (offset: number) => void
  api: { current: AnchorApi | null }
}): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const followingEnd = useCallback(() => false, [])
  const { record, holdScrollToTop } = useBotTranscriptReaderAnchor({
    scrollRef,
    contentRef,
    followingEnd,
    scrollTo
  })
  useEffect(() => {
    api.current = { record, holdScrollToTop }
  }, [api, holdScrollToTop, record])
  return (
    <div ref={scrollRef}>
      <div ref={contentRef}>
        <div data-row="" />
      </div>
    </div>
  )
}

function mountAnchor(scrollTo = vi.fn()) {
  const api: { current: AnchorApi | null } = { current: null }
  const view = render(<AnchorHarness scrollTo={scrollTo} api={api} />)
  const scroller = view.container.firstElementChild as HTMLDivElement
  const content = scroller.firstElementChild as HTMLDivElement
  const row = content.firstElementChild as HTMLDivElement
  setScrollerGeometry(scroller, { scrollTop: 500, scrollHeight: 2000, clientHeight: 500 })
  place(scroller, 0, 500)
  let rowTop = 100
  const setRowTop = (top: number): void => {
    rowTop = top
  }
  Object.defineProperty(row, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect(rowTop, rowTop + 100)
  })
  if (!api.current) {
    throw new Error('anchor API not mounted')
  }
  return { scroller, api: api.current, scrollTo, setRowTop, unmount: view.unmount }
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resizeObservers.clear()
})

it('skips anchor compensation during a held smooth scroll and resumes after scrollend', () => {
  const scrollTo = vi.fn()
  const { scroller, api, setRowTop } = mountAnchor(scrollTo)
  act(() => api.record())
  setRowTop(140)
  nudgeResize()
  expect(scrollTo).toHaveBeenCalledTimes(1)
  expect(scrollTo).toHaveBeenLastCalledWith(540)

  const start = vi.fn()
  const onRelease = vi.fn()
  act(() => api.holdScrollToTop(start, onRelease))
  expect(start).toHaveBeenCalledTimes(1)
  setRowTop(180)
  nudgeResize()
  expect(scrollTo).toHaveBeenCalledTimes(1)

  act(() => {
    scroller.dispatchEvent(new Event('scrollend'))
  })
  expect(onRelease).toHaveBeenCalledTimes(1)
  setRowTop(210)
  nudgeResize()
  expect(scrollTo).toHaveBeenCalledTimes(2)
  expect(scrollTo).toHaveBeenLastCalledWith(530)
})

it('releases the hold when a scroll reaches the top or the reader takes over', () => {
  const scrollTo = vi.fn()
  const { scroller, api, setRowTop } = mountAnchor(scrollTo)
  act(() => api.record())

  act(() => api.holdScrollToTop(vi.fn()))
  setRowTop(140)
  nudgeResize()
  expect(scrollTo).not.toHaveBeenCalled()
  scroller.scrollTop = 0
  act(() => {
    fireEvent.scroll(scroller)
  })
  setRowTop(170)
  nudgeResize()
  expect(scrollTo).toHaveBeenLastCalledWith(30)

  scrollTo.mockClear()
  setRowTop(200)
  act(() => api.holdScrollToTop(vi.fn()))
  nudgeResize()
  expect(scrollTo).not.toHaveBeenCalled()
  act(() => {
    fireEvent.wheel(scroller, { deltaY: -100 })
  })
  setRowTop(230)
  nudgeResize()
  expect(scrollTo).toHaveBeenLastCalledWith(30)
})

it('keeps the hold before the first scroll past 120ms and releases on the no-scroll fallback', () => {
  vi.useFakeTimers()
  const scrollTo = vi.fn()
  const { api, setRowTop } = mountAnchor(scrollTo)
  act(() => api.record())

  const onRelease = vi.fn()
  act(() => api.holdScrollToTop(vi.fn(), onRelease))
  setRowTop(140)
  nudgeResize()
  expect(scrollTo).not.toHaveBeenCalled()
  act(() => {
    vi.advanceTimersByTime(499)
  })
  setRowTop(150)
  nudgeResize()
  expect(scrollTo).not.toHaveBeenCalled()
  act(() => {
    vi.advanceTimersByTime(501)
  })
  expect(onRelease).toHaveBeenCalledTimes(1)
  setRowTop(170)
  nudgeResize()
  expect(scrollTo).toHaveBeenLastCalledWith(520)
})

it('keeps the hold through a 200ms gap between scroll events and settles after 300ms of silence', () => {
  vi.useFakeTimers()
  const scrollTo = vi.fn()
  const { scroller, api, setRowTop } = mountAnchor(scrollTo)
  act(() => api.record())

  const onRelease = vi.fn()
  act(() => api.holdScrollToTop(vi.fn(), onRelease))
  setRowTop(140)
  nudgeResize()
  act(() => {
    scroller.scrollTop = 400
    fireEvent.scroll(scroller)
  })
  act(() => {
    vi.advanceTimersByTime(200)
  })
  setRowTop(150)
  nudgeResize()
  expect(scrollTo).not.toHaveBeenCalled()
  expect(onRelease).not.toHaveBeenCalled()
  act(() => {
    vi.advanceTimersByTime(100)
  })
  expect(onRelease).toHaveBeenCalledTimes(1)
  setRowTop(170)
  nudgeResize()
  expect(scrollTo).toHaveBeenLastCalledWith(420)
})

it('releases the hold immediately when start leaves the scroller at the top', () => {
  const scrollTo = vi.fn()
  const { scroller, api, setRowTop } = mountAnchor(scrollTo)
  act(() => api.record())
  scroller.scrollTop = 0
  const start = vi.fn()
  const onRelease = vi.fn()
  act(() => api.holdScrollToTop(start, onRelease))
  expect(start).toHaveBeenCalledTimes(1)
  expect(onRelease).toHaveBeenCalledTimes(1)
  setRowTop(140)
  nudgeResize()
  expect(scrollTo).toHaveBeenLastCalledWith(40)
})

it('cleans the hold and calls onRelease when start throws', () => {
  const scrollTo = vi.fn()
  const { api, setRowTop } = mountAnchor(scrollTo)
  act(() => api.record())
  const onRelease = vi.fn()
  expect(() =>
    act(() => {
      api.holdScrollToTop(() => {
        throw new Error('scroll failed')
      }, onRelease)
    })
  ).toThrow('scroll failed')
  expect(onRelease).toHaveBeenCalledTimes(1)
  setRowTop(140)
  nudgeResize()
  expect(scrollTo).toHaveBeenLastCalledWith(540)
})

it('calls the previous onRelease when a hold is replaced or unmounted', () => {
  const { scroller, api, unmount } = mountAnchor()
  const firstRelease = vi.fn()
  const secondRelease = vi.fn()
  act(() => api.holdScrollToTop(vi.fn(), firstRelease))
  act(() => api.holdScrollToTop(vi.fn(), secondRelease))
  expect(firstRelease).toHaveBeenCalledTimes(1)
  expect(secondRelease).not.toHaveBeenCalled()
  act(() => {
    fireEvent.keyDown(scroller, { key: 'ArrowUp' })
  })
  expect(secondRelease).toHaveBeenCalledTimes(1)

  const thirdRelease = vi.fn()
  act(() => api.holdScrollToTop(vi.fn(), thirdRelease))
  unmount()
  expect(thirdRelease).toHaveBeenCalledTimes(1)
})

type FollowGeometry = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  itemCount: number
  rowTop: number
  writes: number[]
  scrollToElement: ReturnType<typeof vi.fn>
}

function installFollowScroller(node: HTMLDivElement, geometry: FollowGeometry): void {
  Object.defineProperties(node, {
    scrollTop: {
      configurable: true,
      get: () => geometry.scrollTop,
      set: (value: number) => {
        const max = Math.max(0, geometry.scrollHeight - geometry.clientHeight)
        geometry.scrollTop = Math.min(Math.max(value, 0), max)
        geometry.writes.push(geometry.scrollTop)
      }
    },
    scrollHeight: { configurable: true, get: () => geometry.scrollHeight },
    clientHeight: { configurable: true, get: () => geometry.clientHeight }
  })
  place(node, 0, geometry.clientHeight)
  Object.defineProperty(node, 'scrollTo', { configurable: true, value: geometry.scrollToElement })
}

function FollowHarness({
  geometry,
  api
}: {
  geometry: FollowGeometry
  api: { current: ReturnType<typeof useBotTranscriptFollow> | null }
}): React.JSX.Element {
  const follow = useBotTranscriptFollow({
    itemCount: geometry.itemCount,
    isWorking: false,
    isVisible: true,
    preserveReaderOnViewportResize: true
  })
  useEffect(() => {
    api.current = follow
  })
  const { scrollRef } = follow
  const setScroller = useCallback(
    (node: HTMLDivElement | null) => {
      scrollRef.current = node
      if (node) {
        installFollowScroller(node, geometry)
      }
    },
    [geometry, scrollRef]
  )
  return (
    <div ref={setScroller} {...follow.scrollerProps}>
      <div ref={follow.contentRef}>
        <div data-row="" />
      </div>
    </div>
  )
}

function mountFollow(initial: Partial<FollowGeometry> = {}) {
  const geometry: FollowGeometry = {
    scrollTop: 1500,
    scrollHeight: 2000,
    clientHeight: 500,
    itemCount: 3,
    rowTop: 100,
    writes: [],
    scrollToElement: vi.fn(),
    ...initial
  }
  const api: { current: ReturnType<typeof useBotTranscriptFollow> | null } = { current: null }
  const view = render(<FollowHarness geometry={geometry} api={api} />)
  const scroller = view.container.firstElementChild as HTMLDivElement
  const content = scroller.firstElementChild as HTMLDivElement
  const row = content.firstElementChild as HTMLDivElement
  Object.defineProperty(row, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect(geometry.rowTop, geometry.rowTop + 100)
  })
  if (!api.current) {
    throw new Error('follow API not mounted')
  }
  return {
    geometry,
    api: api.current,
    scroller,
    rerender: () => view.rerender(<FollowHarness geometry={geometry} api={api} />)
  }
}

it('scrollToTop leaves follow before a held smooth scroll so activity growth cannot re-pin or compensate', () => {
  vi.useFakeTimers()
  const { geometry, api, scroller } = mountFollow()
  // Record the reader anchor before the click, as a real prior scroll would.
  nudgeResize()
  geometry.writes.length = 0
  geometry.scrollToElement.mockClear()

  act(() => api.scrollToTop())
  expect(geometry.scrollToElement).toHaveBeenCalledTimes(1)
  expect(geometry.scrollToElement).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })

  geometry.rowTop = 140
  nudgeResize()
  act(() => {
    geometry.scrollTop = 400
    fireEvent.scroll(scroller)
  })
  geometry.rowTop = 180
  nudgeResize()
  expect(geometry.writes).toEqual([])

  act(() => {
    scroller.dispatchEvent(new Event('scrollend'))
  })
  geometry.rowTop = 210
  nudgeResize()
  expect(geometry.writes).toEqual([430])
})

it('holds follow off through a shrink clamp and restores it after release at the bottom', () => {
  vi.useFakeTimers()
  const { geometry, api, scroller, rerender } = mountFollow()
  geometry.writes.length = 0
  geometry.scrollToElement.mockClear()

  act(() => api.scrollToTop())
  expect(geometry.scrollToElement).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })

  // Shorter real rows replace tall estimates: content shrinks and the browser clamps scrollTop near the tail.
  geometry.scrollHeight = 1500
  geometry.scrollTop = 1000
  act(() => {
    fireEvent.scroll(scroller)
  })

  nudgeResize()
  geometry.itemCount = 4
  rerender()
  expect(geometry.writes).toEqual([])

  act(() => {
    scroller.dispatchEvent(new Event('scrollend'))
  })
  act(() => {
    fireEvent.wheel(scroller, { deltaY: 100 })
    geometry.scrollTop = 1000
    fireEvent.scroll(scroller)
  })
  nudgeResize()
  expect(geometry.writes).toEqual([1000])
})

it('keeps following set by jumpToLatest through a held scroll and follows again after release', () => {
  vi.useFakeTimers()
  const { geometry, api, scroller } = mountFollow()
  geometry.writes.length = 0
  geometry.scrollToElement.mockClear()

  act(() => api.scrollToTop())
  expect(geometry.scrollToElement).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })

  act(() => api.jumpToLatest())
  expect(geometry.writes).toEqual([1500])
  act(() => {
    fireEvent.scroll(scroller)
  })
  geometry.writes.length = 0
  act(() => {
    scroller.dispatchEvent(new Event('scrollend'))
  })
  nudgeResize()
  expect(geometry.writes).toEqual([1500])
})
