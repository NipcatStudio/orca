// A bot's items as its Items tab shows them (every open one, closed ones by page), read from the bot's
// host and re-read when its items or workers change; and the owner's writes to them.
import { botRefKey, callBotRpc, type BotRef } from '@/lib/bot-hosts'
import type { Bot } from '../../../../../shared/bot-types'
import {
  BOT_ITEM_LIMITS,
  type BotItem,
  type BotItemCommentSkill,
  type BotItemEvent
} from '../../../../../shared/bots/bot-items'
import type { BotItemsListRead } from '../../../../../shared/bots/bot-item-schema'
import { loadBotItemsList } from '../../../../../shared/bots/bot-items-list-load'
import type { BotChangeKind } from '../../../../../shared/bots/bot-change-scope'
import { botItemsNoticeParts } from '../../../../../shared/bots/bot-items-notice-parts'
import {
  createBotHostRead,
  useBotHostRead,
  type BotHostRead,
  type BotHostReadState
} from '../use-bot-host-read'
import { useBotHostReadPending, useBotHostReadState } from '../use-bot-host-read-state'
import { compactBotItemsForKeep, KEPT_COMPACT_ITEM_LISTS } from './bot-items-kept-cache'
import {
  ITEMS_KINDS,
  KEPT_ITEM_LISTS,
  botItemsListCall,
  useBotChatItems,
  useBotLaneItems,
  useStableBotItemChats
} from './use-bot-scoped-items'

export { KEPT_ITEM_LISTS, useBotChatItems, useBotLaneItems, useStableBotItemChats }

export type BotItemsRead = BotItemsListRead

/** Work changes come in bursts, so reads start at most this often. */
const ITEMS_MIN_READ_GAP_MS = 500

const itemsRead: BotHostRead<BotItemsRead> = createBotHostRead<BotItemsRead>(
  'bots.items.owner.list',
  (result: BotItemsRead) => result,
  'Failed to read bot items:',
  ITEMS_KINDS,
  ITEMS_MIN_READ_GAP_MS,
  // Reopening shows the last list at once while it re-reads (a big bot's read takes seconds), for the
  // bots read most recently.
  KEPT_ITEM_LISTS,
  {
    partsOf: (scope, botId) => botItemsNoticeParts(scope, botId),
    maxParts: BOT_ITEM_LIMITS.listPageMax,
    // The first read after a reopen builds on the kept list, whose deeper pages missed the notices while
    // it was closed: it reads every loaded page again, not only once the first page moves.
    load: (bot, previous, ask, show, live, waiting) =>
      loadBotItemsList(botItemsListCall(bot, null, 'default'), previous, ask, {
        show,
        live,
        waiting,
        pageUnmoved: !itemsRead.landed(botRefKey(bot))
      }),
    compactForKeep: compactBotItemsForKeep,
    compactKeepLimit: KEPT_COMPACT_ITEM_LISTS
  }
)

/** The bot's next Closed page, read in turn with its list's other reads; the list as it lands. */
export function readMoreBotItems(bot: BotRef): Promise<BotItemsRead | null> {
  return itemsRead.requestMore(bot)
}

export function useBotItems(
  bot: Bot | null,
  kinds?: readonly BotChangeKind[],
  /** See `useBotHostRead`. */
  rereadHeld = true
): {
  read: BotItemsRead | null
  state: BotHostReadState
  /** The latest re-read failed; `read` is the last good one. */
  refreshFailed: boolean
  /** A read landed since this tab opened; until then `read` may be the bot's kept list. */
  landed: boolean
  /** A re-read is due, running, or deferred while hidden: `read` may be behind. */
  pending: boolean
  retry: () => void
} {
  const read = useBotHostRead(itemsRead, bot, undefined, kinds, rereadHeld)
  const pending = useBotHostReadPending(itemsRead, bot)
  return { read, ...useBotHostReadState(itemsRead, bot), pending }
}

/**
 * Whether `read` is the bot's list as of now, without subscribing: it is the one held, a read landed since its
 * surfaces opened, the latest read didn't fail, and none is due, running or deferred. A surface's report of it can
 * lag a frame behind the store; this can't.
 */
export function isBotItemsReadCurrent(bot: BotRef, read: BotItemsRead): boolean {
  const key = botRefKey(bot)
  return (
    itemsRead.snapshot(key) === read &&
    itemsRead.landed(key) &&
    !itemsRead.pending(key) &&
    !itemsRead.refreshFailed(key)
  )
}

/** The bot's items as an Items tab (or Activity) last read them, without subscribing; null until one has. */
export function botItemsLastRead(bot: BotRef): readonly BotItem[] | null {
  return itemsRead.snapshot(botRefKey(bot))?.items ?? null
}

/** The item as an Items tab last read it, without subscribing; null until one has. */
export function botItemLastRead(bot: BotRef, uid: string): BotItem | null {
  return itemsRead.snapshot(botRefKey(bot))?.items.find((item) => item.uid === uid) ?? null
}

/** Whether an open Items tab has landed a full items read for this bot, without subscribing. */
export function isBotItemsReadLanded(bot: BotRef): boolean {
  return itemsRead.landed(botRefKey(bot))
}

export type BotItemShow = {
  laneHandoffEventId?: string
  item: BotItem
  events: BotItemEvent[]
  nextCursor?: string
  earlierCursor?: string
}

/** Events after `after`, or with `newest` the newest page (before `before`). */
export function showBotItem(
  bot: BotRef,
  uid: string,
  page: { after: string } | { newest: true; before?: string }
): Promise<BotItemShow> {
  return callBotRpc(bot, 'bots.items.owner.show', { botId: bot.id, item: uid, ...page })
}

/** `images`: chat-attachment paths on the bot's host; files ride in `text` as `@path`. `requestId`:
 *  this comment's id, so a resend returns the comment already made; only for a host that takes it. */
export function commentOnBotItem(
  bot: BotRef,
  uid: string,
  text: string,
  images: readonly string[] = [],
  requestId?: string,
  questionId?: string,
  plain = false,
  skills: readonly BotItemCommentSkill[] = [],
  skipped: readonly number[] = []
): Promise<unknown> {
  return callBotRpc(bot, 'bots.items.owner.comment', {
    botId: bot.id,
    item: uid,
    text,
    // An older host refuses these fields, so a comment without them leaves them off.
    ...(images.length > 0 ? { images } : {}),
    ...(requestId ? { requestId } : {}),
    ...(questionId ? { questionId } : {}),
    ...(plain ? { plain } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(skipped.length > 0 ? { skipped } : {})
  })
}

export { botItemsByBot, setBotItemsStatus, snoozeBotItems } from './bot-item-bulk-writes'
