// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'
import { BotItemStickyHeader } from './BotItemStickyHeader'
import { useScrollPaddingBelow } from './use-bot-item-scroll-padding'

type ObserverCallback = (entries: { isIntersecting: boolean }[]) => void
let notify: ObserverCallback | null = null
let observedTarget: Element | null = null
let observedRoot: IntersectionObserverInit['root'] = null

class FakeIntersectionObserver {
  root = null
  rootMargin = ''
  thresholds = []
  constructor(callback: ObserverCallback, options?: IntersectionObserverInit) {
    notify = callback
    observedRoot = options?.root ?? null
  }
  observe(target: Element): void {
    observedTarget = target
  }
  unobserve(): void {}
  disconnect(): void {
    notify = null
  }
  takeRecords(): [] {
    return []
  }
}

const ITEM = makeTestBotItem(12, {
  title: 'Long running item',
  links: [
    {
      kind: 'dispatch',
      ref: 'dispatch-1',
      latest: null,
      title: 'Review worker',
      state: 'working',
      host: null,
      startedAt: null,
      settledAt: null,
      report: null,
      pr: null
    }
  ]
})

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  notify = null
  observedTarget = null
  observedRoot = null
})

it('observes the header end marker and shows the summary once it scrolls past the top', () => {
  const { container } = render(
    <div data-bot-item-scroller="">
      <div data-bot-item-header-end="" />
      <BotItemStickyHeader item={ITEM} />
    </div>
  )
  const scroller = container.querySelector<HTMLDivElement>('[data-bot-item-scroller]')
  const marker = container.querySelector<HTMLElement>('[data-bot-item-header-end]')
  const button = container.querySelector<HTMLButtonElement>('[data-bot-item-sticky-header] button')
  expect(scroller).not.toBeNull()
  expect(marker).not.toBeNull()
  expect(button).not.toBeNull()
  if (!scroller || !marker || !button) {
    return
  }
  expect(observedTarget).toBe(marker)
  expect(observedRoot).toBe(scroller)
  const scrollTo = vi.fn()
  Object.defineProperty(scroller, 'scrollTo', { value: scrollTo, configurable: true })
  expect(button.getAttribute('data-shown')).toBe('false')
  expect(button.hasAttribute('inert')).toBe(true)
  expect(button.textContent).toContain('#12')
  expect(button.textContent).toContain('Long running item')
  expect(button.textContent).toContain('1 running')

  act(() => notify?.([{ isIntersecting: false }]))
  expect(button.getAttribute('data-shown')).toBe('true')
  expect(button.hasAttribute('inert')).toBe(false)

  fireEvent.click(button)
  expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })
})

it('jumps to the top through the provided handler instead of scrolling the DOM directly', () => {
  const onJumpToTop = vi.fn()
  const { container } = render(
    <div data-bot-item-scroller="">
      <div data-bot-item-header-end="" />
      <BotItemStickyHeader item={ITEM} onJumpToTop={onJumpToTop} />
    </div>
  )
  const scroller = container.querySelector<HTMLDivElement>('[data-bot-item-scroller]')
  const button = container.querySelector<HTMLButtonElement>('[data-bot-item-sticky-header] button')
  expect(scroller).not.toBeNull()
  expect(button).not.toBeNull()
  if (!scroller || !button) {
    return
  }
  const scrollTo = vi.fn()
  Object.defineProperty(scroller, 'scrollTo', { value: scrollTo, configurable: true })
  fireEvent.click(button)
  expect(onJumpToTop).toHaveBeenCalledTimes(1)
  expect(scrollTo).not.toHaveBeenCalled()
})

it('measures the 28px sticky bar as the scroller scroll padding', () => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    get: () => 28,
    configurable: true
  })
  function Harness(): React.JSX.Element {
    const scrollRef = useRef<HTMLDivElement>(null)
    const headerRef = useScrollPaddingBelow(scrollRef, ITEM)
    return (
      <div data-bot-item-scroller="" ref={scrollRef}>
        <BotItemStickyHeader item={ITEM} headerRef={headerRef} />
      </div>
    )
  }
  const { container } = render(<Harness />)
  const scroller = container.querySelector<HTMLDivElement>('[data-bot-item-scroller]')
  expect(scroller?.style.scrollPaddingTop).toBe('28px')
  Reflect.deleteProperty(HTMLElement.prototype, 'offsetHeight')
})
