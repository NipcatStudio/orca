// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { BotItemJumps } from './BotItemJumpToTop'

function Harness({ showJump = false }: { showJump?: boolean }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <TooltipProvider>
      <div data-testid="scroller" ref={ref}>
        <BotItemJumps scroller={ref} show={showJump} jump={() => {}} />
      </div>
    </TooltipProvider>
  )
}

function scrollerOf(container: HTMLElement): HTMLDivElement {
  const scroller = container.querySelector<HTMLDivElement>('[data-testid="scroller"]')
  if (!scroller) {
    throw new Error('missing test scroller')
  }
  return scroller
}

function setScrollTop(scroller: HTMLDivElement, initial: number): (value: number) => void {
  let value = initial
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => value,
    set: (next: number) => {
      value = next
    },
    configurable: true
  })
  return (next: number) => {
    value = next
  }
}

afterEach(cleanup)

it('shows the top button past 300px and scrolls back to top on click', () => {
  const { container } = render(<Harness />)
  const scroller = scrollerOf(container)
  const setTop = setScrollTop(scroller, 0)
  const scrollTo = vi.fn()
  Object.defineProperty(scroller, 'scrollTo', { value: scrollTo, configurable: true })
  const top = container.querySelector<HTMLButtonElement>('[data-bot-item-jump-top]')
  expect(top).not.toBeNull()
  if (!top) {
    return
  }
  expect(top.getAttribute('aria-label')).toBe('Back to top')
  expect(top.getAttribute('data-shown')).toBe('false')

  setTop(250)
  fireEvent.scroll(scroller)
  expect(top.getAttribute('data-shown')).toBe('false')

  setTop(301)
  fireEvent.scroll(scroller)
  expect(top.getAttribute('data-shown')).toBe('true')

  fireEvent.click(top)
  expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' })
})

it('stays shown while jump to latest is hidden at the bottom', () => {
  const { container } = render(<Harness showJump={false} />)
  const scroller = scrollerOf(container)
  setScrollTop(scroller, 400)
  fireEvent.scroll(scroller)
  const top = container.querySelector<HTMLButtonElement>('[data-bot-item-jump-top]')
  const latest = container.querySelector<HTMLButtonElement>('[data-native-chat-jump-latest]')
  expect(top?.getAttribute('data-shown')).toBe('true')
  expect(latest?.getAttribute('data-shown')).toBe('false')
})
