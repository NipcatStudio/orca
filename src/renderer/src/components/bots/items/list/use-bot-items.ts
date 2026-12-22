// A bot's items as its Items tab shows them (every open one, closed ones by page), read from the bot's
// host and re-read when its items or workers change; and the owner's writes to them.
import { botRefKey, callBotRpc, type BotRef } from '@/lib/bot-hosts'
import { onBotsChanged } from '@/lib/bots-changed-window-event'
import type { Bot } from '#shared/bot-types'
import { LOCAL_EXECUTION_HOST_ID } from '#shared/execution-host/execution-host'
import {
  BOT_ITEM_LIMITS,
  type BotItem,
  type BotItemCommentSkill
} from '#shared/bots/items/bot-items'
import { botItemsWhoseParams, type BotItemsWhose } from '#shared/bots/chats/bot-chat-people'
import type { BotItemsListRead } from '#shared/bots/items/bot-item-schema'
import { loadBotItemsList, type BotItemsListCall } from '#shared/bots/items/bot-items-list-load'
import type { BotChangeKind, BotChangeScope } from '#shared/bots/core/bot-change-scope'
import { botItemsNoticeParts } from '#shared/bots/items/bot-items-notice-parts'
import { BotReadMoreFailed } from '#shared/bots/core/bot-read-more-failed'
import { addBotReadAsk, botReadLoadAsk, type BotReadAsk } from '../../hosts/bot-host-read-asks'
import {
  documentHidden,
  onBotDocumentVisibilityChange,
  onBotSystemResumed,
  onBotWindowFocus
} from '@/lib/bot-visibility-listener'
import {
  createBotHostRead,
  useBotHostRead,
  type BotHostRead,
  type BotHostReadState
} from '../../hosts/use-bot-host-read'
import { useBotHostReadPending, useBotHostReadState } from '../../hosts/use-bot-host-read-state'
import { compactBotItemsForKeep, KEPT_COMPACT_ITEM_LISTS } from './bot-items-kept-cache'
import {
  ITEMS_KINDS,
  KEPT_ITEM_LISTS,
  botItemsListCall,
  useBotChatItems,
  useBotLaneItems
} from '../use-bot-scoped-items'
import type { RpcResultByMethod } from '#shared/rpc-contract/rpc-result-by-method'

export { KEPT_ITEM_LISTS, useBotChatItems, useBotLaneItems }

export type BotItemsRead = BotItemsListRead

/** Work changes come in bursts, so reads start at most this often. */
const ITEMS_MIN_READ_GAP_MS = 500
const ITEMS_REVALIDATE_ON_RETURN_MS = 30_000

function pauseWhenHidden(canPause: boolean, defer: () => void) {
  return () => {
    if (!canPause || !documentHidden()) {
      return false
    }
    defer()
    return true
  }
}

const itemsRead: BotHostRead<BotItemsRead> = createBotHostRead(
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
      loadBotItemsList(
        botItemsListCall(bot, null, 'default', null, ask.background),
        previous,
        ask,
        {
          show,
          live,
          waiting,
          pause: pauseWhenHidden(ask.whole ? ask.background && !ask.pageUnmoved : !ask.more, () =>
            itemsRead.noteMissed(bot, null)
          ),
          pageUnmoved: ask.pageUnmoved
        }
      ),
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
  rereadHeld = true,
  shown = true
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
  const read = useBotHostRead(
    itemsRead,
    bot,
    undefined,
    kinds,
    rereadHeld,
    shown ? ITEMS_REVALIDATE_ON_RETURN_MS : undefined
  )
  const pending = useBotHostReadPending(itemsRead, bot)
  return { read, ...useBotHostReadState(itemsRead, bot), pending }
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

type BotItemShowReply = RpcResultByMethod['bots.items.owner.show']

/** What a call without `eventsOnly` gets. */
export type BotItemShow = Extract<BotItemShowReply, { item: object }>
type BotItemShowEvents = Exclude<BotItemShowReply, BotItemShow>

type BotItemShowPage =
  | { after: string; eventsOnly?: boolean }
  | { newest: true; before?: string; eventsOnly?: boolean }

/** Events after `after`, or with `newest` the newest page (before `before`). */
export function showBotItem(
  bot: BotRef,
  uid: string,
  page: BotItemShowPage & { eventsOnly?: false }
): Promise<BotItemShow>
export function showBotItem(
  bot: BotRef,
  uid: string,
  page: BotItemShowPage & { eventsOnly: true }
): Promise<BotItemShowEvents>
export function showBotItem(
  bot: BotRef,
  uid: string,
  page: BotItemShowPage
): Promise<BotItemShowReply> {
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
