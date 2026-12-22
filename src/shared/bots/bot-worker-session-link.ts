// Which bot item and lane a worker's chat session belongs to, the same for a worker on this computer and
// one a bot dispatched to another paired computer: a chat's pane key names its session on every host.
import type { BotChatTreeChat } from './chat-tree/bot-chat-tree'
import type { BotItem } from './items/bot-items'
import { botItemsLinkedToSession } from './bot-item-session-links'
import { resolveSessionBotLane } from './bot-lane-chat-membership'
import type { BotLaneView } from './bot-lanes'
import { chatPaneKey } from '../agent-session/view/chat-pane-address'

export type BotWorkerLane = Pick<BotLaneView, 'id' | 'slug' | 'name' | 'state'>

export type BotWorkerSessionLink = {
  dispatchId: string | null
  items: BotItem[]
  lane: BotWorkerLane | null
}

/** The chat that dispatched the session's worker, and that worker's Dispatch: matched by the orchestration
 *  context's Dispatch when this window has one, else by the worker row's pane key (a remote worker's
 *  context lives on its own host, but the bot's chat tree still lists its pane). */
function dispatchingChat(
  chats: readonly BotChatTreeChat[],
  sessionId: string,
  contextDispatchId: string | null
): { chat: BotChatTreeChat | null; dispatchId: string | null } {
  const paneKey = chatPaneKey(sessionId)
  for (const chat of chats) {
    for (const worker of [...chat.running, ...chat.finished]) {
      const byDispatch = contextDispatchId !== null && worker.dispatchId === contextDispatchId
      if (byDispatch || worker.paneKey === paneKey) {
        return { chat, dispatchId: worker.dispatchId ?? contextDispatchId }
      }
    }
  }
  return { chat: null, dispatchId: contextDispatchId }
}

/** The worker session's items (by its Dispatch, or made in it) and its lane: an item's own lane first,
 *  else the lane whose chat dispatched it. */
export function resolveBotWorkerSessionLink({
  sessionId,
  contextDispatchId,
  chats,
  items,
  lanes
}: {
  sessionId: string
  contextDispatchId: string | null
  chats: readonly BotChatTreeChat[]
  items: readonly BotItem[]
  lanes: readonly BotLaneView[]
}): BotWorkerSessionLink {
  const { chat, dispatchId } = dispatchingChat(chats, sessionId, contextDispatchId)
  const linked = botItemsLinkedToSession(items, sessionId, dispatchId)
  const itemLane = linked.find((item) => item.lane?.state === 'active')?.lane ?? null
  const chatLane = chat
    ? resolveSessionBotLane(lanes, chat.liveSessionId ?? chat.chatId, chat.chatId)
    : null
  const lane =
    itemLane ??
    (chatLane?.status === 'current' ? chatLane.lane : null) ??
    (chat?.origin === 'home' && !chat.homeOf
      ? (lanes.find((entry) => entry.slug === 'home' && entry.state === 'active') ?? null)
      : null)
  return {
    dispatchId,
    items: linked,
    lane: lane ? { id: lane.id, slug: lane.slug, name: lane.name, state: lane.state } : null
  }
}
