// Which temp chats "Clear temp chats" may delete: never Home, any lane's chat (current or retired), or a
// chat still doing something the owner would lose.
import { botChatOffersDelete, type BotChatTreeChat } from './chat-tree/bot-chat-tree'
import { partitionBotChatsByLanes } from './bot-lane-chat-membership'
import type { BotLaneView } from './bot-lanes'

/** Idle, read and without workers: nothing is replying, waiting on the owner, or running under it. */
function tempChatIsSettled(chat: BotChatTreeChat): boolean {
  return (
    chat.live === 'idle' &&
    chat.runningTotal === 0 &&
    chat.running.length === 0 &&
    !chat.unread &&
    !chat.unseen
  )
}

/** The temp chats a bulk clear deletes, re-deriving lane membership so no lane chat slips through. */
export function clearableBotTempChats(
  chats: readonly BotChatTreeChat[],
  lanes: readonly BotLaneView[]
): BotChatTreeChat[] {
  return partitionBotChatsByLanes(chats, lanes).ephemeralChats.filter(
    (chat) =>
      chat.origin !== 'home' &&
      chat.homeOf === undefined &&
      chat.person === undefined &&
      botChatOffersDelete(chat) &&
      tempChatIsSettled(chat)
  )
}
