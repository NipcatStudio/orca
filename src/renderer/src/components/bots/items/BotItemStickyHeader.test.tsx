// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeTestBotItem } from '../../../../../shared/bots/bot-item.test-fixture'
import { BotItemStickyHeader } from './BotItemStickyHeader'

type ObserverCallback = (entries: { isIntersecting: boolean }[]) => void
let notify: ObserverCallback | null = null

class FakeIntersectionObserver {
  root = null
  rootMargin = ''
  thresholds = []
  constructor(callback: ObserverCallback) {
    notify = callback
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    notify = null
  }
  takeRecords(): [] {
    return []
  }
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  notify = null
})

it('shows the compact summary once the header scrolls off and returns to the top on click', () => {
  const item = makeTestBotItem(12, {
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
  const { container } = render(
    <div data-bot-item-scroller="">
      <BotItemStickyHeader item={item} />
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
