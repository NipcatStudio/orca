import { ipcRenderer } from 'electron'
import {
  HISTORY_SWIPE_AVAILABILITY_CHANNEL,
  type HistorySwipeAvailability,
  type HistorySwipeIndicatorState
} from '../../../shared/history-swipe/history-swipe-gesture'

export type HistorySwipeUiApi = {
  onBotPanelHistoryNavigate: (callback: (direction: 'back' | 'forward') => void) => () => void
  /** Two-finger history swipe progress for the back/forward indicator; null hides it. */
  onHistorySwipe: (callback: (indicator: HistorySwipeIndicatorState | null) => void) => () => void
  /** Reports whether Orca app history can navigate back/forward so main avoids locking unavailable swipes. */
  setHistorySwipeAvailability: (availability: HistorySwipeAvailability) => void
}

export const historySwipeUiApi = {
  onBotPanelHistoryNavigate: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, direction: 'back' | 'forward') =>
      callback(direction)
    ipcRenderer.on('ui:botPanelHistoryNavigate', listener)
    return () => ipcRenderer.removeListener('ui:botPanelHistoryNavigate', listener)
  },
  onHistorySwipe: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      indicator: HistorySwipeIndicatorState | null
    ) => callback(indicator)
    ipcRenderer.on('ui:historySwipe', listener)
    return () => ipcRenderer.removeListener('ui:historySwipe', listener)
  },
  setHistorySwipeAvailability: (availability) => {
    ipcRenderer.send(HISTORY_SWIPE_AVAILABILITY_CHANNEL, availability)
  }
} satisfies HistorySwipeUiApi
