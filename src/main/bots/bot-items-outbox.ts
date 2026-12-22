import { BotItemsWrites } from './bot-items-writes'
import { askingSiblingChat } from './bot-item-chat-questions'
import type { BotItemEventRecord, BotItemMail, BotItemRecord } from './bot-items-schema'
import { eventRecordOf } from './bot-items-rows'

const OWED_MAIL_PAGE = 50

/** Receipt history is immutable even when forgetBot clears a member’s mail flag. */
export type ActionMailEvents = Pick<BotItemEventRecord, 'id' | 'itemUid' | 'kind'>[]

export class BotItemsOutbox extends BotItemsWrites {
  private actionMailEvents(action: number): ActionMailEvents {
    // A transaction starts at its first event id and cannot interleave with another write.
    const rows = this.db.prepare(
      'SELECT id, item_uid, kind, action FROM item_events WHERE id >= ? ORDER BY id'
    )
    const events: ActionMailEvents = []
    for (const row of rows.iterate(action)) {
      if (row.action !== action) {
        break
      }
      events.push({ id: Number(row.id), itemUid: String(row.item_uid), kind: String(row.kind) })
    }
    return events
  }

  /** Mail the host still owes, a page of writes after `afterAction`, oldest first: one per write
   *  and chat. `through` is the page's last write, or null when none are left. */
  owedMail(afterAction: number) {
    const rows = this.db
      .prepare(
        `SELECT * FROM item_events WHERE mail = 'owed' AND action IN (
         SELECT DISTINCT action FROM item_events WHERE mail = 'owed' AND action > ?
          ORDER BY action LIMIT ?)
        ORDER BY id`
      )
      .all(afterAction, OWED_MAIL_PAGE)
    const mails = new Map<string, BotItemMail & { actionEvents: ActionMailEvents }>()
    const items = new Map<string, BotItemRecord | null>()
    let through: number | null = null
    let actionEvents: ActionMailEvents = []
    for (const row of rows) {
      const event = eventRecordOf(row)
      let item = items.get(event.itemUid)
      if (item === undefined) {
        item = this.get(event.itemUid)
        items.set(event.itemUid, item)
      }
      if (through !== row.action) {
        through = Number(row.action)
        actionEvents = this.actionMailEvents(through)
      }
      if (item) {
        const { ownerBotId, chatId } = item
        const key = JSON.stringify([row.action, ownerBotId, item.laneId ?? chatId])
        const mail = mails.get(key)
        if (mail) {
          mail.changes.push({ event, item })
        } else {
          const askedByChatId = askingSiblingChat(this.db, event, item)
          mails.set(key, {
            id: event.id,
            ownerBotId,
            chatId,
            askedByChatId,
            actionEvents,
            changes: [{ event, item }]
          })
        }
      }
    }
    return { mails: [...mails.values()], through }
  }

  markMailSent(eventIds: readonly number[]): void {
    this.transaction(() => {
      this.db
        .prepare(
          "UPDATE item_events SET mail = 'sent' WHERE mail = 'owed' AND id IN (SELECT value FROM json_each(?))"
        )
        .run(JSON.stringify(eventIds))
    })
  }
}
