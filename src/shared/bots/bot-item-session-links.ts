// The items a chat session is about: what it made (its Chat is the session), and what the worker
// running in it works on (the item links its Dispatch).
import type { BotItem } from './items/bot-items'
import { botItemsByDispatch, filterBotItems } from './bot-item-groups'

/** `dispatchId`: the Dispatch the session runs as a worker of, when it is one. */
export function botItemsLinkedToSession(
  items: readonly BotItem[],
  sessionId: string,
  dispatchId: string | null
): BotItem[] {
  const chatUids = new Set(
    filterBotItems(items, { chatIds: [sessionId], botIds: null, needsYou: false }).map(
      (item) => item.uid
    )
  )
  const dispatchUid =
    dispatchId === null ? undefined : botItemsByDispatch(items).get(dispatchId)?.uid
  return items.filter((item) => chatUids.has(item.uid) || item.uid === dispatchUid)
}

/** Items belonging to `laneId`, plus any item linked by the active worker's `dispatchId`. */
export function botItemsLinkedToLane(
  items: readonly BotItem[],
  laneId: string,
  dispatchId: string | null
): BotItem[] {
  const dispatchUid =
    dispatchId === null ? undefined : botItemsByDispatch(items).get(dispatchId)?.uid
  return items.filter((item) => item.lane?.id === laneId || item.uid === dispatchUid)
}
