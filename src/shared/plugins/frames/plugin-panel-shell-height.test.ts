import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { FRAME_EVENTS } from './plugin-frame-bridge'
import { PLUGIN_FRAME_HEIGHT_SCRIPT } from './plugin-panel-shell-height'

// Drive the actual shell through layout passes, applying the host's minimum between reports.
function panel(layout: (viewport: number) => number, fixedRoot = false) {
  const view = Object.assign(new EventTarget(), { innerHeight: 480, innerWidth: 360, scrollY: 0 })
  const heights: number[] = []
  let pending: (() => void) | null = null
  let mutate = (): void => {}
  let resize = (): void => {}
  const root = {
    clientWidth: 360,
    getBoundingClientRect: () => ({
      height: fixedRoot ? view.innerHeight : layout(view.innerHeight)
    }),
    computedStyleMap: () => new Map([['height', { unit: fixedRoot ? 'percent' : 'px' }]]),
    get scrollHeight() {
      return Math.max(view.innerHeight, layout(view.innerHeight))
    }
  }
  runInNewContext(`${PLUGIN_FRAME_HEIGHT_SCRIPT}\nobserveHeight()`, {
    window: view,
    document: {
      documentElement: root,
      body: { children: [] },
      createRange: () => ({
        selectNodeContents: () => {},
        getBoundingClientRect: () => ({ bottom: layout(view.innerHeight) })
      })
    },
    getComputedStyle: () => ({ paddingBottom: '0px' }),
    E: FRAME_EVENTS,
    performance,
    setTimeout: (callback: () => void) => {
      pending = callback
      return 1
    },
    clearTimeout: () => {
      pending = null
    },
    ResizeObserver: class {
      constructor(schedule: () => void) {
        resize = schedule
        schedule()
      }
      observe(): void {}
      disconnect(): void {}
    },
    MutationObserver: class {
      constructor(onChange: (records: unknown[]) => void) {
        mutate = () => onChange([])
      }
      observe(): void {}
      disconnect(): void {}
    },
    post: ({ payload }: { payload: number }) => {
      heights.push(payload)
      const applied = Math.max(480, payload)
      if (applied !== view.innerHeight) {
        view.innerHeight = applied
        view.dispatchEvent(new Event('resize'))
      }
    }
  })
  function settle(): number {
    for (let i = 0; i < 10 && pending; i++) {
      const measure = pending
      pending = null
      measure()
    }
    expect(pending).toBeNull()
    return view.innerHeight
  }
  return { view, heights, settle, change: mutate, resize }
}

it('settles a max-height breakpoint at the larger actual viewport until content or width changes', () => {
  let content = 0
  const p = panel((viewport) => content || (viewport <= 500 ? 800 : 350))
  expect(p.settle()).toBe(800)
  expect(p.heights).toEqual([800, 350, 800])
  p.view.dispatchEvent(new Event('resize'))
  expect(p.settle()).toBe(800)
  expect(p.heights).toHaveLength(3)
  content = 650
  p.view.innerWidth = 640
  p.view.dispatchEvent(new Event('resize'))
  expect(p.settle()).toBe(650)
  content = 0
  p.change()
  expect(p.settle()).toBe(800)
  content = 300
  p.change()
  expect(p.settle()).toBe(480)
})

it('preserves cycle history when resize updates attributes or text without changing layout', () => {
  const p = panel((viewport) => (viewport <= 500 ? 800 : 350))
  p.view.addEventListener('resize', p.change)
  expect(p.settle()).toBe(800)
  p.change()
  expect(p.settle()).toBe(800)
  expect(p.heights).toEqual([800, 350, 800])
})

it('unlocks on a CSS-only expansion at the settled viewport and settles again on collapse', () => {
  let expanded = false
  const p = panel((viewport) => (expanded ? 1200 : viewport <= 500 ? 800 : 350))
  expect(p.settle()).toBe(800)
  expanded = true
  p.resize()
  expect(p.settle()).toBe(1200)
  expect(p.heights).toEqual([800, 350, 800, 1200])
  expanded = false
  p.resize()
  expect(p.settle()).toBe(800)
})

it('bounds feedback from 100vh plus padding and still tracks later form edits', () => {
  let form = 0
  const p = panel((viewport) => form || viewport + 24)
  expect(p.settle()).toBe(552)
  for (const height of [1224, 604, 1004]) {
    form = height
    p.change()
    expect(p.settle()).toBe(height)
  }
  form = 1300
  p.change()
  p.view.dispatchEvent(new Event('pagehide'))
  expect(p.settle()).toBe(1004)
})

it('remeasures mutations even when the percentage-height root never resizes', () => {
  let content = 200
  const p = panel(() => content, true)
  expect(p.settle()).toBe(480)
  content = 1200
  p.change()
  expect(p.settle()).toBe(1200)
  content = 200
  p.change()
  expect(p.settle()).toBe(480)
})
