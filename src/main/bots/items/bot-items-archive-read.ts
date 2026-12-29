// Item facts that decide whether a temp chat's work is finished: direct chat ownership and automation links.
import type SyncDatabase from '../../sqlite/sync-database'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import { statusOf, optionalInteger, text } from './bot-items-rows'
import type { BotItemStatus } from '#shared/bots/items/bot-items'

export type BotArchiveItemReference = {
  itemNumber: number
  urlToken: string
}

export type BotArchiveItemFact = {
  uid: string
  number: number
  chatId: string
  status: BotItemStatus
  closedAt: number | null
  updatedAt: number
  automationIds: string[]
  urls: string[]
}

export function readArchiveItems(
  db: SyncDatabase,
  botId: string,
  chatIds: readonly string[],
  automationIds: readonly string[],
  references: readonly BotArchiveItemReference[] = []
): BotArchiveItemFact[] {
  const byUid = new Map<string, BotArchiveItemFact>()
  const add = (row: SqliteRow, automationId: string | null): void => {
    const uid = text(row, 'uid')
    let item = byUid.get(uid)
    if (!item) {
      item = {
        uid,
        number: optionalInteger(row, 'number') ?? 0,
        chatId: text(row, 'chat_id'),
        status: statusOf(row.status),
        closedAt: optionalInteger(row, 'closed_at'),
        updatedAt: optionalInteger(row, 'updated_at') ?? 0,
        automationIds: [],
        urls: []
      }
      byUid.set(uid, item)
    }
    if (automationId !== null && !item.automationIds.includes(automationId)) {
      item.automationIds.push(automationId)
    }
  }
  if (chatIds.length > 0) {
    const rows = db
      .prepare(
        `SELECT uid, number, chat_id, status, closed_at, updated_at FROM items
         WHERE owner_bot_id = ? AND chat_id IN (SELECT value FROM json_each(?))`
      )
      .all(botId, JSON.stringify(chatIds))
    for (const row of rows) {
      add(row, null)
    }
  }
  if (automationIds.length > 0) {
    const rows = db
      .prepare(
        `SELECT i.uid, i.number, i.chat_id, i.status, i.closed_at, i.updated_at, l.ref AS automation_id
         FROM item_links AS l JOIN items AS i ON i.uid = l.item_uid
         WHERE l.kind = 'automation' AND i.owner_bot_id = ?
           AND l.ref IN (SELECT value FROM json_each(?))`
      )
      .all(botId, JSON.stringify(automationIds))
    for (const row of rows) {
      add(row, text(row, 'automation_id'))
    }
  }
  if (references.length > 0) {
    const numbers = [...new Set(references.map((entry) => entry.itemNumber))]
    const rows = db
      .prepare(
        `SELECT uid, number, chat_id, status, closed_at, updated_at FROM items
         WHERE owner_bot_id = ? AND number IN (SELECT value FROM json_each(?))`
      )
      .all(botId, JSON.stringify(numbers))
    for (const row of rows) {
      add(row, null)
    }
  }
  const uids = [...byUid.keys()]
  if (uids.length > 0) {
    const rows = db
      .prepare(
        `SELECT item_uid, ref FROM item_links
         WHERE kind = 'url' AND item_uid IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(uids))
    for (const row of rows) {
      const item = byUid.get(text(row, 'item_uid'))
      const ref = text(row, 'ref')
      if (item && !item.urls.includes(ref)) {
        item.urls.push(ref)
      }
    }
  }
  return [...byUid.values()]
}
