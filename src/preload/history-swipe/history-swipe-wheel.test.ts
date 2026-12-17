// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { historySwipeLanding, blocksHistorySwipe } from './history-swipe-wheel'

it('reserves only marked panels and still yields to editors, exclusions and horizontal scroll', () => {
  const panel = document.createElement('div')
  const row = document.createElement('div')
  panel.append(row)
  document.body.append(panel)
  try {
    const path = [row, panel]
    expect(historySwipeLanding(path)).toEqual({})
    panel.dataset.orcaHistorySurface = 'bot-panel'
    expect(historySwipeLanding(path)).toEqual({ surface: 'bot-panel' })
    expect(blocksHistorySwipe(path, -40)).toBe(false)
    for (const name of ['xterm', 'monaco-editor']) {
      row.className = name
      expect(blocksHistorySwipe(path, -40)).toBe(true)
    }
    row.className = ''
    row.dataset.orcaHistorySwipeIgnore = ''
    expect(blocksHistorySwipe(path, -40)).toBe(true)
    row.dataset.orcaHistorySwipeIgnore = 'false'
    row.style.overflowX = 'auto'
    Object.defineProperties(row, { scrollWidth: { value: 200 }, clientWidth: { value: 100 } })
    expect(blocksHistorySwipe(path, 40)).toBe(true)
    expect(blocksHistorySwipe(path, -40)).toBe(false)
  } finally {
    panel.remove()
  }
})
