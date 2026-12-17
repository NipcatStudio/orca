import { isBotPanelTarget } from '../../../../shared/history-swipe/history-swipe-surface-targets'
import type { HistorySwipeDirection } from '../../../../shared/history-swipe/history-swipe-gesture'
import { isModalBackdropShown } from '@/lib/overlay-interaction/visible-overlay'
import { botPanelHistory } from './bot-panel-history'

export function navigateBotPanel(direction: HistorySwipeDirection): void {
  if (!isModalBackdropShown()) {
    void botPanelHistory.navigate(direction)
  }
}

export function handlePanelShortcut(direction: HistorySwipeDirection): boolean {
  if (!isBotPanelTarget(document.activeElement)) {
    return false
  }
  navigateBotPanel(direction)
  return true
}
