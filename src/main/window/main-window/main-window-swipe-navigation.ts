import { webContents, type BrowserWindow } from 'electron'
import { getLoadedBrowserHub } from '../../browser/hub/browser-hub-loader'
import {
  BOT_PANEL_SELECTOR,
  HISTORY_SWIPE_EXCLUDED_SURFACE_SELECTOR,
  REMOTE_BROWSER_FRAME_SELECTOR,
  REMOTE_BROWSER_PAGE_ID_ATTRIBUTE
} from '../../../shared/history-swipe/history-swipe-surface-targets'
import {
  canAppHistorySwipe,
  routeHistorySwipe,
  sendHistoryNavigation,
  trackAppHistorySwipeAvailability,
  trackHistorySwipe
} from '../../browser/guest-lifecycle/input/history-swipe-tracking'

// Returns the hovered local guest's id, 'skip' over an unattached guest or a surface that owns the
// swipe itself, the streamed page's id over a remote frame, else null.
const HOVERED_PAGE_PROBE = `(() => {
  const hovered = Array.from(document.querySelectorAll(':hover')).pop()
  if (hovered && hovered.closest(${JSON.stringify(HISTORY_SWIPE_EXCLUDED_SURFACE_SELECTOR)})) return 'skip'
  if (hovered?.closest(${JSON.stringify(BOT_PANEL_SELECTOR)})) {
    return hovered.closest('[data-orca-history-swipe-ignore]:not([data-orca-history-swipe-ignore="false"])') ? 'skip' : {surface:'bot-panel'}
  }
  const frame = document.querySelector(${JSON.stringify(`${REMOTE_BROWSER_FRAME_SELECTOR}:hover`)})
  if (frame) return frame.closest('[' + ${JSON.stringify(REMOTE_BROWSER_PAGE_ID_ATTRIBUTE)} + ']')?.getAttribute(${JSON.stringify(REMOTE_BROWSER_PAGE_ID_ATTRIBUTE)}) ?? 'skip'
  const page = document.querySelector('webview:hover')
  if (!page) return null
  try { return page.getWebContentsId() } catch { return 'skip' }
})()`

/**
 * Two-finger swipes over Orca's own UI step workspace history (pages handle their own swipes).
 * The native `swipe` event covers three-finger page swipes and devices that emit it.
 */
export function installMainWindowSwipeNavigation(mainWindow: BrowserWindow): void {
  if (process.platform !== 'darwin') {
    return
  }
  const host = mainWindow.webContents
  const cleanupAvailability = trackAppHistorySwipeAvailability(host)
  const cleanupSwipe = trackHistorySwipe({
    contents: host,
    isSuppressed: () => false,
    canNavigate: (direction, surface) => canAppHistorySwipe(host, direction, surface),
    onUpdate: (update) => routeHistorySwipe(host, update)
  })
  mainWindow.once('closed', () => {
    cleanupSwipe()
    cleanupAvailability()
  })
  mainWindow.on('swipe', (_event, swipe: string) => {
    if (swipe !== 'left' && swipe !== 'right') {
      return
    }
    if (host.isDestroyed()) {
      return
    }
    // Electron emits 'left' for NSEvent deltaX == 1.0 (Back in WebKit/Safari) and 'right' for -1.0.
    const direction = swipe === 'left' ? 'back' : 'forward'
    host.executeJavaScript(HOVERED_PAGE_PROBE).then(
      (hovered: unknown) => {
        if (
          typeof hovered === 'object' &&
          hovered &&
          'surface' in hovered &&
          hovered.surface === 'bot-panel'
        ) {
          if (!host.isDestroyed() && canAppHistorySwipe(host, direction, 'bot-panel')) {
            host.send('ui:botPanelHistoryNavigate', direction)
          }
          return
        }
        if (hovered === null) {
          sendHistoryNavigation(host, direction)
          return
        }
        // Why: a streamed page keeps its history on its own host, so this window relays the step.
        if (typeof hovered === 'string') {
          if (hovered !== 'skip') {
            sendHistoryNavigation(host, direction, undefined, hovered)
          }
          return
        }
        const guest = typeof hovered === 'number' ? webContents.fromId(hovered) : undefined
        const browserPageId = guest
          ? (getLoadedBrowserHub()?.browserManager.getTabIdForWebContentsId(guest.id) ?? null)
          : null
        if (guest && !guest.isDestroyed() && guest.hostWebContents === host && browserPageId) {
          sendHistoryNavigation(host, direction, { guest, browserPageId })
        }
      },
      () => {}
    )
  })
}
