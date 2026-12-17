import {
  HISTORY_SWIPE_AVAILABILITY_CHANNEL,
  readHistorySwipeAvailability,
  type HistorySwipeAvailability,
  type HistorySwipeDirection,
  type HistorySwipeSurface
} from '../../../../shared/history-swipe/history-swipe-gesture'

const appHistoryAvailability = new WeakMap<Electron.WebContents, HistorySwipeAvailability>()

export function canAppHistorySwipe(
  renderer: Electron.WebContents | null | undefined,
  direction: HistorySwipeDirection,
  surface?: HistorySwipeSurface
): boolean {
  const availability = renderer ? appHistoryAvailability.get(renderer) : undefined
  if (surface === 'bot-panel') {
    return availability?.botPanel?.[direction] === true
  }
  if (!availability) {
    return true
  }
  return availability[direction]
}

/** Tracks each window renderer's app-history availability so unavailable swipes don't freeze scrolling. */
export function trackAppHistorySwipeAvailability(host: Electron.WebContents): () => void {
  if (process.platform !== 'darwin') {
    return () => {}
  }
  const onMessage = (event: Electron.IpcMainEvent, channel: string, ...args: unknown[]): void => {
    if (
      channel !== HISTORY_SWIPE_AVAILABILITY_CHANNEL ||
      host.isDestroyed() ||
      !host.mainFrame ||
      event.senderFrame !== host.mainFrame
    ) {
      return
    }
    const availability = readHistorySwipeAvailability(args[0])
    if (availability) {
      appHistoryAvailability.set(host, availability)
    }
  }
  const onNavigation = (
    details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>
  ): void => {
    if (details.isMainFrame && !details.isSameDocument) {
      appHistoryAvailability.delete(host)
    }
  }
  host.on('ipc-message', onMessage)
  host.on('did-start-navigation', onNavigation)
  return () => {
    appHistoryAvailability.delete(host)
    if (!host.isDestroyed()) {
      host.off('ipc-message', onMessage)
      host.off('did-start-navigation', onNavigation)
    }
  }
}
