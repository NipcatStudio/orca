// The Chats tab split by lanes: the pinned lanes, the temp chats under them (as a person pick scopes
// them), retired lane history, and which temp chats a bulk clear may delete.
import { useMemo } from 'react'
import type { BotChatTreeChat } from '#shared/bots/chat-tree/bot-chat-tree'
import { botChatListView } from '#shared/bots/chat-tree/bot-chat-tree-view'
import { botChatOfPick, type BotChatPersonPick } from '#shared/bots/chats/bot-chat-people'
import { partitionBotChatsByLanes } from '#shared/bots/bot-lane-chat-membership'
import type { BotLaneView } from '#shared/bots/bot-lanes'
import { clearableBotTempChats } from '#shared/bots/bot-temp-chat-clearing'

export function useBotChatsTabLanes({
  chats,
  lanes,
  pick,
  steps,
  viewingOwn
}: {
  chats: readonly BotChatTreeChat[]
  lanes: readonly BotLaneView[]
  pick: BotChatPersonPick
  steps: number
  /** Lanes and Clear are the viewer's own; another person's pick lists their chats flat. */
  viewingOwn: boolean
}) {
  const partitioned = useMemo(() => partitionBotChatsByLanes(chats, lanes), [chats, lanes])
  const scopedEphemeral = useMemo(
    () =>
      pick.kind === 'everyone'
        ? partitioned.ephemeralChats
        : partitioned.ephemeralChats.flatMap((chat) => botChatOfPick(pick, chat) ?? []),
    [partitioned.ephemeralChats, pick]
  )
  const scopedArchived = useMemo(
    () =>
      pick.kind === 'everyone'
        ? partitioned.archivedChats
        : partitioned.archivedChats.flatMap((chat) => botChatOfPick(pick, chat) ?? []),
    [partitioned.archivedChats, pick]
  )
  const scopedRetired = useMemo(
    () =>
      pick.kind === 'everyone'
        ? partitioned.retiredChats
        : partitioned.retiredChats.flatMap((entry) => {
            const matched = botChatOfPick(pick, entry.chat)
            return matched ? [{ ...entry, chat: matched }] : []
          }),
    [partitioned.retiredChats, pick]
  )
  const ephemeralView = useMemo(
    () => botChatListView(partitioned.ephemeralChats, { steps, query: '', search: null, pick }),
    [partitioned.ephemeralChats, steps, pick]
  )
  // A search hit that is a lane's current chat draws the lane's glyph.
  const laneSlugByChat = useMemo(
    () =>
      new Map(
        partitioned.activeLanes.flatMap((lane) => {
          const current = partitioned.chatByLaneId.get(lane.id)
          return current ? [[current.chatId, lane.slug] as const] : []
        })
      ),
    [partitioned]
  )
  const clearable = useMemo(
    () => (viewingOwn ? clearableBotTempChats(scopedEphemeral, lanes) : []),
    [viewingOwn, scopedEphemeral, lanes]
  )
  return {
    activeLanes: partitioned.activeLanes,
    hasLanes: partitioned.activeLanes.length > 0 && viewingOwn,
    scopedEphemeral,
    scopedArchived,
    scopedRetired,
    ephemeralView,
    laneSlugByChat,
    clearable
  }
}
