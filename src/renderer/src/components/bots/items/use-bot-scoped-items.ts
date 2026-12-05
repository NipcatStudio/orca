// Scoped item reads by chat selection, lane, or person, sharing cache and failure state per scope.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { botRefKey, callBotRpc, type BotRef } from '@/lib/bot-hosts'
import { onBotsChanged } from '@/lib/bots-changed-window-event'
import { BOT_ITEM_LIMITS } from '../../../../../shared/bots/bot-items'
import { botItemsWhoseParams, type BotItemsWhose } from '../../../../../shared/bots/bot-chat-people'
import type { BotItemsListRead } from '../../../../../shared/bots/bot-item-schema'
import {
  loadBotItemsList,
  type BotItemsListCall
} from '../../../../../shared/bots/bot-items-list-load'
import type { BotChangeKind } from '../../../../../shared/bots/bot-change-scope'
import { botItemsNoticeParts } from '../../../../../shared/bots/bot-items-notice-parts'
import { BotReadMoreFailed } from '../../../../../shared/bots/bot-read-more-failed'
import { addBotReadAsk, botReadLoadAsk, type BotReadAsk } from '../bot-host-read-asks'

export const ITEMS_KINDS: readonly BotChangeKind[] = ['items', 'workers']
const LANE_ITEMS_KINDS: readonly BotChangeKind[] = ['items', 'workers', 'bot']

/** Bots whose last Items list stays after their tabs close. */
export const KEPT_ITEM_LISTS = 20

/** The read's chat scope: one chat as `chatId`, which every host takes; several as `chatIds`, which a host
 *  before it ignores. Only a group's panel names several, and groups live on this computer's host. */
function chatScope(chatIds: readonly string[] | null): { chatId?: string; chatIds?: string[] } {
  return !chatIds ? {} : chatIds.length === 1 ? { chatId: chatIds[0] } : { chatIds: [...chatIds] }
}

/** The list call for a bot (or some of its chats, or one lane, or one person's), every read a summary. */
export function botItemsListCall(
  bot: BotRef,
  chatIds: readonly string[] | null,
  whose: BotItemsWhose,
  laneId: string | null = null
): BotItemsListCall {
  return (params) =>
    callBotRpc<BotItemsListRead>(bot, 'bots.items.owner.list', {
      botId: bot.id,
      ...chatScope(chatIds),
      ...(laneId ? { laneId } : {}),
      ...botItemsWhoseParams(whose),
      summary: true,
      ...params
    })
}

/** The filter's chats, kept as long as they are the same chats: a new array of them reads nothing again. */
export function useStableBotItemChats(chatIds: readonly string[] | null): readonly string[] | null {
  // Session ids hold no line breaks.
  const key = chatIds ? chatIds.join('\n') : null
  return useMemo(() => (key === null ? null : key === '' ? [] : key.split('\n')), [key])
}

const EMPTY_SCOPED_READ: BotItemsListRead = { items: [], counts: {}, seenEventId: 'e0' }
const keptScopedReads = new Map<string, BotItemsListRead>()

function scopedReadKey(
  bot: BotRef,
  chats: readonly string[] | null,
  whose: BotItemsWhose,
  laneId: string | null
): string {
  return JSON.stringify([botRefKey(bot), chats, whose, laneId])
}

function keepScopedRead(key: string, value: BotItemsListRead): void {
  keptScopedReads.delete(key)
  keptScopedReads.set(key, value)
  for (const oldest of keptScopedReads.keys()) {
    if (keptScopedReads.size <= KEPT_ITEM_LISTS) {
      break
    }
    keptScopedReads.delete(oldest)
  }
}

/** These chats' or lane's items, or one person's, while the filter shows them, with their own counts and Closed
 *  pages; re-read on change, one read at a time. */
export function useBotChatItems(
  bot: BotRef,
  chatIds: readonly string[] | null,
  whose: BotItemsWhose = 'default',
  laneId: string | null = null
): {
  read: BotItemsListRead | null
  failed: boolean
  /** A read of this scope landed since it was asked for here; until then `read` may be a kept list. */
  landed: boolean
  retry: () => void
  /** Their next Closed page; the list as it lands, or null when that read failed. */
  readMore: () => Promise<BotItemsListRead | null>
} {
  const { hostId, id } = bot
  const chats = useStableBotItemChats(chatIds)
  type Scoped = {
    chats: readonly string[] | null
    laneId: string | null
    whose: BotItemsWhose
    value: BotItemsListRead
  }
  const [read, setRead] = useState<Scoped | null>(null)
  // Keyed by scope, like `landed`: a failure is the scope's that failed, never the next pick's.
  const [failedKey, setFailedKey] = useState<string | null>(null)
  const [landedKey, setLandedKey] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const moreRef = useRef<() => Promise<BotItemsListRead | null>>(async () => null)
  // The last read of this scope outlives a Retry, so it keeps its loaded Closed depth.
  const kept = useRef<Scoped | null>(null)
  useEffect(() => {
    if ((chats === null && laneId === null && whose === 'default') || chats?.length === 0) {
      return
    }
    const call = botItemsListCall({ hostId, id }, chats, whose, laneId)
    const key = scopedReadKey({ hostId, id }, chats, whose, laneId)
    let live = true
    let last: BotItemsListRead | null =
      kept.current?.chats === chats &&
      kept.current.laneId === laneId &&
      kept.current.whose === whose
        ? kept.current.value
        : (keptScopedReads.get(key) ?? null)
    if (last) {
      setRead({ chats, laneId, whose, value: last })
    }
    let missed = false
    // One read out at a time; asks during it share one more after it, so the last to land is newest.
    let reading = false
    let waiting: BotReadAsk = null
    let more: ((value: BotItemsListRead | null) => void)[] = []
    const start = (): void => {
      if (reading || (!waiting && more.length === 0)) {
        return
      }
      reading = true
      // After a failed read, what it missed is unknown: the next reads whole.
      const ask = botReadLoadAsk(waiting, more.length > 0, Boolean(last && !missed))
      const tell = more
      waiting = null
      more = []
      let landed: BotItemsListRead | null = null
      const land = (value: BotItemsListRead): void => {
        if (live && value !== last) {
          last = value
          kept.current = { chats, laneId, whose, value }
          keepScopedRead(key, value)
          setRead({ chats, laneId, whose, value })
        }
      }
      loadBotItemsList(call, last, ask, { show: land, live: () => live, pageUnmoved: true })
        .then((value) => {
          if (live) {
            landed = value
            land(value)
            setLandedKey(key)
            missed = false
            setFailedKey((failed) => (failed === key ? null : failed))
          }
        })
        .catch((error: unknown) => {
          console.warn('[bots] items: reading a chat’s items failed', error)
          // What a read with a failed Show more read stands; that ask fails (its caller says so).
          if (error instanceof BotReadMoreFailed) {
            if (live) {
              land(error.landed)
              missed = false
              setFailedKey((failed) => (failed === key ? null : failed))
            }
          } else if (ask.whole || ask.parts.length > 0) {
            missed = true
            if (live) {
              setFailedKey(key)
            }
          }
        })
        .finally(() => {
          tell.forEach((told) => told(landed))
          reading = false
          if (live) {
            start()
          }
        })
    }
    const load = (uids: readonly string[] | null): void => {
      waiting = addBotReadAsk(waiting, uids, BOT_ITEM_LIMITS.listPageMax)
      start()
    }
    moreRef.current = () =>
      new Promise((told) => {
        more.push(told)
        start()
      })
    load(null)
    const stop = onBotsChanged(
      (_host, change) => load(laneId ? null : botItemsNoticeParts(change, id)),
      hostId,
      {
        botId: id,
        kinds: laneId ? LANE_ITEMS_KINDS : ITEMS_KINDS
      }
    )
    return () => {
      live = false
      stop()
      more.splice(0).forEach((told) => told(null))
    }
  }, [hostId, id, chats, laneId, whose, attempt])
  const retry = useCallback(() => setAttempt((value) => value + 1), [])
  const readMore = useCallback(() => moreRef.current(), [])
  if (chats?.length === 0) {
    return { read: EMPTY_SCOPED_READ, failed: false, landed: true, retry, readMore }
  }
  const currentKey = scopedReadKey({ hostId, id }, chats, whose, laneId)
  return {
    read:
      read && read.chats === chats && read.laneId === laneId && read.whose === whose
        ? read.value
        : null,
    failed: failedKey === currentKey,
    landed: landedKey === currentKey,
    retry,
    readMore
  }
}

/** Lane-scoped items read with isolated cache and failure keys per `laneId`. */
export function useBotLaneItems(
  bot: BotRef,
  laneId: string | null,
  whose: BotItemsWhose = 'default'
): ReturnType<typeof useBotChatItems> {
  return useBotChatItems(bot, null, whose, laneId)
}
