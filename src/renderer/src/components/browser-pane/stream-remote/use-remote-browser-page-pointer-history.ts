import { useEffect, type RefObject } from 'react'
import { REMOTE_BROWSER_PAGE_ID_ATTRIBUTE } from '../../../../../shared/history-swipe/history-swipe-surface-targets'
import { getRemoteBrowserHistoryMethod } from './remote-browser-page-input-model'

type RemoteHistoryMethod = NonNullable<ReturnType<typeof getRemoteBrowserHistoryMethod>>

/** A swipe over this pane names the page its pane stamps, the same attribute main reads to route it. */
function pageIdOf(viewport: HTMLElement): string | null {
  const pane = viewport.closest(`[${REMOTE_BROWSER_PAGE_ID_ATTRIBUTE}]`)
  return pane?.getAttribute(REMOTE_BROWSER_PAGE_ID_ATTRIBUTE) ?? null
}

/** Mouse back/forward buttons and a two-finger swipe over a streamed page step its history on the host. */
export function useRemoteBrowserPagePointerHistory({
  isActive,
  remoteViewportRef,
  runRemoteNavigation
}: {
  isActive: boolean
  remoteViewportRef: RefObject<HTMLDivElement | null>
  runRemoteNavigation: (method: RemoteHistoryMethod) => Promise<void> | void
}): void {
  useEffect(() => {
    const viewport = remoteViewportRef.current
    if (!isActive || !viewport) {
      return
    }
    // Why both: in the paired web client the outer browser would also step its own history unless
    // the press is claimed.
    const claimSideButton = (event: MouseEvent): RemoteHistoryMethod | null => {
      const method = getRemoteBrowserHistoryMethod(event.button)
      if (method) {
        event.preventDefault()
      }
      return method
    }
    const handleMouseUp = (event: MouseEvent): void => {
      const method = claimSideButton(event)
      if (method) {
        // Why: the page steps its own history; the workspace's Back chord must not also run behind it.
        event.stopPropagation()
        void runRemoteNavigation(method)
      }
    }
    // Why: main routes a swipe over this pane's frame to this page, whose history lives on its host.
    const unsubscribeSwipe = window.api.ui.onBrowserHistoryNavigate(
      ({ browserPageId, direction }) => {
        if (browserPageId !== pageIdOf(viewport)) {
          return
        }
        void runRemoteNavigation(direction === 'back' ? 'browser.back' : 'browser.forward')
      }
    )
    viewport.addEventListener('mousedown', claimSideButton)
    viewport.addEventListener('mouseup', handleMouseUp)
    return () => {
      unsubscribeSwipe()
      viewport.removeEventListener('mousedown', claimSideButton)
      viewport.removeEventListener('mouseup', handleMouseUp)
    }
  }, [isActive, remoteViewportRef, runRemoteNavigation])
}
