// Nipcat fork: where a two-finger swipe goes besides Orca's own workspace history. Upstream's
// recognizer decides when a swipe commits; these say which surface owns it before that.
//
// Why a selector list and not only upstream's `data-orca-history-swipe-ignore`: the surfaces below are
// rendered by third-party widgets (xterm, Monaco) that we do not own, so the attribute cannot ride on
// their root element.

export const BOT_PANEL_SELECTOR = '[data-orca-history-surface="bot-panel"]'

export function isBotPanelTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(BOT_PANEL_SELECTOR) !== null
}

/** Surfaces that consume a horizontal two-finger swipe themselves: typing, editing and board panning. */
export const HISTORY_SWIPE_EXCLUDED_SURFACE_SELECTOR = [
  '.xterm',
  '.monaco-editor',
  '.monaco-diff-editor',
  '[data-combined-diff-viewport]',
  '.cm-editor',
  '[data-workspace-board-sheet]',
  '[data-workspace-board-lane-grid]',
  '[data-workspace-board-selection-surface]',
  'input[type="range"]',
  '[role="slider"]'
].join(', ')

/** The streamed page's frame: its history lives on the host, so Orca steps that instead of its own. */
export const REMOTE_BROWSER_FRAME_SELECTOR = '[data-testid="remote-browser-frame"]'
/** The remote pane stamps its browser page id here; the frame above is inside it. */
export const REMOTE_BROWSER_PAGE_ID_ATTRIBUTE = 'data-browser-annotate-page'

/** True when the swipe landed on a surface that owns horizontal swipes. */
export function swipeLandingIsExcluded(path: readonly EventTarget[]): boolean {
  for (const target of path) {
    if (target instanceof Element && target.matches(HISTORY_SWIPE_EXCLUDED_SURFACE_SELECTOR)) {
      return true
    }
  }
  return false
}

/** The browser page a swipe over a streamed pane steps, or null over Orca's own UI. */
export function swipeLandingRemotePageId(path: readonly EventTarget[]): string | null {
  const overFrame = path.some(
    (target) => target instanceof Element && target.matches(REMOTE_BROWSER_FRAME_SELECTOR)
  )
  if (!overFrame) {
    return null
  }
  for (const target of path) {
    if (!(target instanceof Element)) {
      continue
    }
    const pageId = target.getAttribute(REMOTE_BROWSER_PAGE_ID_ATTRIBUTE)
    if (pageId) {
      return pageId
    }
  }
  return null
}

/** Which surface owns a horizontal swipe landing on `path`. */
export function historySwipeLanding(
  path: EventTarget[]
): { surface: 'bot-panel' } | { remotePageId: string } | Record<string, never> {
  if (path.some((target) => target instanceof Element && target.matches(BOT_PANEL_SELECTOR))) {
    return { surface: 'bot-panel' }
  }
  const remotePageId = swipeLandingRemotePageId(path)
  return remotePageId ? { remotePageId } : {}
}
