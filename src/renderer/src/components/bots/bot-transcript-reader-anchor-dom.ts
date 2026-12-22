import { BOT_ITEM_ACTIVITY_SLOT_ATTRIBUTE } from './items/activity/use-bot-item-activity-window'

export type AnchorPoint = { node: Element; offset: number; scrollTop: number }
export type Anchor = AnchorPoint & { fallback?: AnchorPoint }
type TopRowPick = { node: Element; top: number; fallback?: { node: Element; top: number } }

const BINARY_SEARCH_THRESHOLD = 16

/** Visual-to-layout Y scale when an ancestor transforms the scroller (e.g. popover zoom-in). */
export function scrollerScale(scroller: HTMLElement, scrollerRect: DOMRect): number {
  const scale = scroller.offsetHeight > 0 ? scrollerRect.height / scroller.offsetHeight : 1
  return scale > 0 ? scale : 1
}

/** Finds the first child whose bottom extends past `edge`, using binary search on large vertical lists. */
function firstBelowEdge(
  children: HTMLCollection,
  edge: number
): { index: number; rect: DOMRect } | null {
  const len = children.length
  if (len === 0) {
    return null
  }
  if (len >= BINARY_SEARCH_THRESHOLD) {
    const firstRect = children[0]!.getBoundingClientRect()
    if (firstRect.bottom > edge) {
      return { index: 0, rect: firstRect }
    }
    const lastRect = children[len - 1]!.getBoundingClientRect()
    if (firstRect.bottom <= lastRect.bottom) {
      if (lastRect.bottom <= edge) {
        return null
      }
      let lo = 1
      let hi = len - 1
      let bestRect = lastRect
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        const rect = children[mid]!.getBoundingClientRect()
        if (rect.bottom > edge) {
          hi = mid
          bestRect = rect
        } else {
          lo = mid + 1
        }
      }
      return { index: lo, rect: bestRect }
    }
  }
  for (let i = 0; i < len; i++) {
    const rect = children[i]!.getBoundingClientRect()
    if (rect.bottom > edge) {
      return { index: i, rect }
    }
  }
  return null
}

/** The first visible row below any sticky header, preferring stable activity slots over transient leaves. */
function topRow(
  scroller: HTMLElement,
  content: HTMLElement,
  scrollerRect: DOMRect,
  scale: number
): TopRowPick {
  const paddingTop = Math.max(0, Number.parseFloat(scroller.style.scrollPaddingTop) || 0)
  const edge = scrollerRect.top + paddingTop * scale
  let node: Element = content
  let nodeTop: number | null = null
  let fallback: { node: Element; top: number } | undefined
  for (;;) {
    const found = firstBelowEdge(node.children, edge)
    if (!found) {
      return { node, top: nodeTop ?? node.getBoundingClientRect().top, fallback }
    }
    const next = node.children[found.index]!
    if (next.hasAttribute(BOT_ITEM_ACTIVITY_SLOT_ATTRIBUTE)) {
      if (found.rect.top >= edge || next.children.length === 0) {
        return { node: next, top: found.rect.top }
      }
      fallback = { node: next, top: found.rect.top }
      node = next
      nodeTop = found.rect.top
      continue
    }
    if (found.rect.top >= edge || next.children.length === 0) {
      return { node: next, top: found.rect.top, fallback }
    }
    node = next
    nodeTop = found.rect.top
  }
}

function offsetFromTop(
  top: number,
  scrollerRect: DOMRect,
  scrollTop: number,
  scale: number
): number {
  return (top - scrollerRect.top) / scale + scrollTop
}

function isRendered(node: Element): boolean {
  return node.isConnected && node.getClientRects().length > 0
}

export function liveAnchor(held: Anchor | null): AnchorPoint | null {
  if (!held) {
    return null
  }
  if (isRendered(held.node)) {
    return held
  }
  return held.fallback && isRendered(held.fallback.node) ? held.fallback : null
}

export function contentOffset(
  scroller: HTMLElement,
  node: Element,
  scrollerRect: DOMRect,
  scale: number
): number {
  return offsetFromTop(node.getBoundingClientRect().top, scrollerRect, scroller.scrollTop, scale)
}

export function captureAnchor(
  scroller: HTMLElement,
  content: HTMLElement,
  scrollerRect: DOMRect,
  scale: number
): Anchor {
  const picked = topRow(scroller, content, scrollerRect, scale)
  const scrollTop = scroller.scrollTop
  return {
    node: picked.node,
    offset: offsetFromTop(picked.top, scrollerRect, scrollTop, scale),
    scrollTop,
    fallback:
      picked.fallback && picked.fallback.node !== picked.node
        ? {
            node: picked.fallback.node,
            offset: offsetFromTop(picked.fallback.top, scrollerRect, scrollTop, scale),
            scrollTop
          }
        : undefined
  }
}
