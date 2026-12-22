// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { handlePanelShortcut } from './bot-panel-input'
import { botPanelHistory } from './bot-panel-history'
import { installMouseHistoryButtons } from '@/app-shell/app-commands/mouse-history-buttons'
import { readBounds } from '@/app-shell/chrome/HistorySwipeIndicator'

it('keeps focus and pointer routing independent and consumes a full side-button sequence once', () => {
  const left = document.createElement('button')
  left.dataset.appPageColumn = ''
  const right = document.createElement('section')
  right.dataset.orcaHistorySurface = 'bot-panel'
  const child = document.createElement('button')
  right.append(child)
  document.body.append(left, right)
  const app: string[] = []
  const remove = installMouseHistoryButtons(window, (direction) => app.push(direction))
  const key = 'input'
  const leave = botPanelHistory.attach({ key, show: () => {} })
  const press = (target: Element, button: number) => {
    for (const type of ['mousedown', 'mouseup', 'auxclick']) {
      const event = new MouseEvent(type, { button, bubbles: true, cancelable: true })
      target.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
    }
  }
  try {
    botPanelHistory.visit(key, { tab: 'bot-activity' })
    botPanelHistory.visit(key, { tab: 'bot-chats' })
    botPanelHistory.visit(key, { tab: 'bot-people' })
    left.focus()
    expect(handlePanelShortcut('back')).toBe(false)
    press(child, 3)
    expect(botPanelHistory.current(key)).toEqual({ tab: 'bot-chats' })
    child.focus()
    expect(handlePanelShortcut('back')).toBe(true)
    expect(handlePanelShortcut('back')).toBe(true)
    press(child, 3)
    expect(app).toEqual([])
    press(left, 4)
    expect(app).toEqual(['forward'])
    press(child, 4)
    expect(botPanelHistory.current(key)).toEqual({ tab: 'bot-chats' })
    const modal = document.createElement('div')
    modal.dataset.slot = 'dialog-overlay'
    document.body.append(modal)
    try {
      handlePanelShortcut('forward')
      expect(botPanelHistory.current(key)).toEqual({ tab: 'bot-chats' })
    } finally {
      modal.remove()
    }
    expect(handlePanelShortcut('forward')).toBe(true)
    expect(botPanelHistory.current(key)).toEqual({ tab: 'bot-people' })
  } finally {
    leave()
    remove()
    right.remove()
    left.remove()
  }
})

it('clips progress to its own column even with two available histories', () => {
  const left = document.createElement('div')
  const right = document.createElement('div')
  left.dataset.appPageColumn = ''
  right.dataset.orcaHistorySurface = 'bot-panel'
  left.getBoundingClientRect = () => new DOMRect(50, 20, 600, 480)
  right.getBoundingClientRect = () => new DOMRect(650, 20, 320, 480)
  document.body.append(left, right)
  try {
    const state = { direction: 'back', browserPageId: null, progress: 1 } as const
    expect(readBounds({ ...state, surface: 'bot-panel' })).toEqual({
      left: 650,
      top: 20,
      width: 320,
      height: 480
    })
    expect(readBounds(state)).toEqual({ left: 50, top: 20, width: 600, height: 480 })
  } finally {
    left.remove()
    right.remove()
  }
})
