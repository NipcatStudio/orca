// When a temp chat is archived: every item tied to it is terminal, nothing is running or waiting on it,
// and an explicit restore (or newer work) has not lifted a prior archive.
import type { BotChatArchive, BotLaneStore } from './bot-lanes'
import { isOpenBotItemStatus, type BotItemStatus } from './items/bot-items'

export function botChatArchiveActive(
  archive: Pick<BotChatArchive, 'archivedAt' | 'restoredAt'> | null | undefined
): boolean {
  return Boolean(
    archive && (archive.restoredAt === undefined || archive.archivedAt > archive.restoredAt)
  )
}

/** The bot's currently archived chats, oldest archive record order. */
export function activeBotChatArchives(
  store: Pick<BotLaneStore, 'archivedChats'> | null | undefined,
  botId: string
): { chatId: string; archivedAt: number }[] {
  return (store?.archivedChats ?? []).flatMap((entry) =>
    entry.botId === botId && botChatArchiveActive(entry)
      ? [{ chatId: entry.chatId, archivedAt: entry.archivedAt }]
      : []
  )
}

/** The bot's chats manually restored from an archive, kept visible in its sidebar. */
export function restoredBotChatArchives(
  store: Pick<BotLaneStore, 'archivedChats'> | null | undefined,
  botId: string
): { chatId: string; restoredAt: number }[] {
  return (store?.archivedChats ?? []).flatMap((entry) =>
    entry.botId === botId && !botChatArchiveActive(entry) && entry.restoredAt !== undefined
      ? [{ chatId: entry.chatId, restoredAt: entry.restoredAt }]
      : []
  )
}

export type BotTempChatArchiveItem = {
  status: BotItemStatus
  closedAt: number | null
  updatedAt?: number
}

export type BotTempChatArchiveDecision =
  | { kind: 'archive'; closedAt: number }
  | { kind: 'restore'; reason: 'items_reopened' | 'chat_reopened' | 'not_temp' }
  | { kind: 'keep' }

/** A completed automation run's title names the item and external review it followed. */
export function parseBotTempChatItemReference(
  title: string
): { itemNumber: number; urlToken: string } | null {
  const item = /\(Item\s*#?(\d+)\)/i.exec(title)
  const ref = /(?:Swarm\s*#|Review\s*#|reviews?\/)\s*(\d+)/i.exec(title)
  if (!item || !ref || !/\brun\s+\d+\b/i.test(title)) {
    return null
  }
  const itemNumber = Number(item[1])
  const urlToken = ref[1]!
  return Number.isSafeInteger(itemNumber) && itemNumber > 0 ? { itemNumber, urlToken } : null
}

function reviewPathHasToken(raw: string, urlToken: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  const segments = url.pathname.split('/').filter(Boolean)
  const review = segments.findIndex((segment) => /^reviews?$/i.test(segment))
  return review !== -1 && segments[review + 1] === urlToken
}

/** Matches a parsed run reference to an item by its number and URL-linked review ref. */
export function botTempChatReferenceMatches(
  item: { number: number; urls: readonly string[] },
  reference: { itemNumber: number; urlToken: string }
): boolean {
  if (item.number !== reference.itemNumber) {
    return false
  }
  return item.urls.some((url) => reviewPathHasToken(url, reference.urlToken))
}

/** The newest terminal item time; null when no item has a recorded time. */
export function newestClosedBotItemAt(items: readonly BotTempChatArchiveItem[]): number | null {
  let newest: number | null = null
  for (const item of items) {
    if (isOpenBotItemStatus(item.status)) {
      continue
    }
    const at = item.closedAt ?? item.updatedAt ?? null
    if (at !== null && (newest === null || at > newest)) {
      newest = at
    }
  }
  return newest
}

export function decideBotTempChatArchive(input: {
  archive?: Pick<BotChatArchive, 'archivedAt' | 'restoredAt'> | null
  items: readonly BotTempChatArchiveItem[]
  /** A lane, Home, worker, background run or other chat that is never auto-archived. */
  excluded: boolean
  /** Live worker, unread direct mail, open question, active run/wait/automation, open tab or queued input. */
  blocked: boolean
  /** A new turn or person send landed after `archive.archivedAt`. */
  reopened: boolean
}): BotTempChatArchiveDecision {
  const active = botChatArchiveActive(input.archive)
  if (active) {
    if (input.excluded) {
      return { kind: 'restore', reason: 'not_temp' }
    }
    if (input.items.some((item) => isOpenBotItemStatus(item.status))) {
      return { kind: 'restore', reason: 'items_reopened' }
    }
    if (input.reopened) {
      return { kind: 'restore', reason: 'chat_reopened' }
    }
    return { kind: 'keep' }
  }
  if (input.excluded || input.items.length === 0) {
    return { kind: 'keep' }
  }
  if (input.items.some((item) => isOpenBotItemStatus(item.status))) {
    return { kind: 'keep' }
  }
  const closedAt = newestClosedBotItemAt(input.items)
  if (closedAt === null) {
    return { kind: 'keep' }
  }
  if (input.archive?.restoredAt !== undefined && closedAt <= input.archive.restoredAt) {
    return { kind: 'keep' }
  }
  if (input.blocked) {
    return { kind: 'keep' }
  }
  return { kind: 'archive', closedAt }
}
