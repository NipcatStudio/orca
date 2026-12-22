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
import {
  acquireActiveScopedBotItemsRead,
  EMPTY_SCOPED_BOT_ITEMS_READ,
  KEPT_ITEM_LISTS,
  scopedBotItemsReadKey
} from './bot-items-kept-cache'

export const ITEMS_KINDS: readonly BotChangeKind[] = ['items', 'workers']
const LANE_ITEMS_KINDS: readonly BotChangeKind[] = ['items', 'workers', 'bot']
export { KEPT_ITEM_LISTS }

const noMoreItems = async (): Promise<BotItemsListRead | null> => null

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
  const scopeKey = scopedBotItemsReadKey({ hostId, id }, chats, whose, laneId)
  type Scoped = {
    key: string
    value: BotItemsListRead
    readMore: () => Promise<BotItemsListRead | null>
  }
  const [read, setRead] = useState<Scoped | null>(null)
  // Keyed by scope, like `landed`: a failure is the scope's that failed, never the next pick's.
  const [failedKey, setFailedKey] = useState<string | null>(null)
  const [landedKey, setLandedKey] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  // The last read of this exact full scope outlives a Retry, so it keeps its loaded Closed depth.
  const kept = useRef<Scoped | null>(null)
  useEffect(() => {
    if ((chats === null && laneId === null && whose === 'default') || chats?.length === 0) {
      kept.current = null
      setRead(null)
      setFailedKey(null)
      setLandedKey(null)
      return
    }
    const call = botItemsListCall({ hostId, id }, chats, whose, laneId)
    const key = scopeKey
    let live = true
    const scopeLease = acquireActiveScopedBotItemsRead(
      botRefKey({ hostId, id }),
      key,
      kept.current?.key === key ? kept.current.value : null
    )
    let last: BotItemsListRead | null = scopeLease.initial
    setFailedKey((failed) => (failed === key ? failed : null))
    setLandedKey((landed) => (landed === key ? landed : null))
    let missed = false
    // One read out at a time; asks during it share one more after it, so the last to land is newest.
    let reading = false
    let waiting: BotReadAsk = null
    let more: ((value: BotItemsListRead | null) => void)[] = []
    const inFlightMore = new Set<(value: BotItemsListRead | null) => void>()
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
      for (const waiter of tell) {
        inFlightMore.add(waiter)
      }
      let landed: BotItemsListRead | null = null
      const land = (value: BotItemsListRead): void => {
        if (live && value !== last) {
          last = value
          kept.current = { key, value, readMore }
          scopeLease.update(value)
          setRead(kept.current)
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
          if (!live) {
            return
          }
          // A failed Show more still leaves the successful refresh in place.
          if (error instanceof BotReadMoreFailed) {
            land(error.landed)
            setLandedKey(key)
            missed = false
            setFailedKey((failed) => (failed === key ? null : failed))
          } else if (ask.whole || ask.parts.length > 0) {
            missed = true
            setFailedKey(key)
          }
        })
        .finally(() => {
          for (const told of tell) {
            if (inFlightMore.delete(told)) {
              told(landed)
            }
          }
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
    const readMore = (): Promise<BotItemsListRead | null> => {
      if (!live) {
        return noMoreItems()
      }
      return new Promise((told) => {
        more.push(told)
        start()
      })
    }
    kept.current = last ? { key, value: last, readMore } : null
    setRead(kept.current)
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
      const inflight = [...inFlightMore]
      inFlightMore.clear()
      inflight.forEach((told) => told(null))
      more.splice(0).forEach((told) => told(null))
      scopeLease.release(last)
    }
  }, [hostId, id, chats, laneId, whose, scopeKey, attempt])
  const retry = useCallback(() => setAttempt((value) => value + 1), [])
  const empty = chats?.length === 0
  const current = read?.key === scopeKey ? read : null
  return {
    read: empty ? EMPTY_SCOPED_BOT_ITEMS_READ : (current?.value ?? null),
    failed: !empty && failedKey === scopeKey,
    landed: empty || landedKey === scopeKey,
    retry,
    readMore: current?.readMore ?? noMoreItems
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
