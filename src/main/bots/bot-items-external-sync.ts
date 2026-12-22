import { isOpenBotItemStatus, type BotItemExternalSync } from '../../shared/bots/bot-items'
import { BotItemError } from './bot-item-error'
import type { BotItemOwnerActor } from './bot-items-input'
import { BotItemsReads } from './bot-items-reads'
import type { BotItemRecord } from './bot-items-schema'

export function assertBotItemVersion(
  item: BotItemRecord,
  expectedVersion: number | undefined
): void {
  if (expectedVersion !== undefined && item.version !== expectedVersion) {
    throw new BotItemError(
      'item_changed',
      `Item ${item.number} changed since you looked. Read it with \`orca bot item show ${item.number}\` and decide whether your update still applies.`
    )
  }
}

export function storedExternalSync(value: BotItemExternalSync = 'inherit') {
  if (value === 'inherit') {
    return null
  }
  if (value === 'on' || value === 'off') {
    return value
  }
  throw new BotItemError('invalid_argument', 'Expected inherit, on or off.')
}

export class BotItemsExternalSync extends BotItemsReads {
  ownerExternalSync(
    uid: string,
    botId: string,
    expectedVersion: number | undefined,
    externalSync: BotItemExternalSync,
    actor: BotItemOwnerActor,
    now = Date.now()
  ): BotItemRecord {
    return this.transaction(() => {
      const item = this.requireItem(uid)
      if (item.ownerBotId !== botId) {
        throw new BotItemError('not_found', 'No such item.')
      }
      assertBotItemVersion(item, expectedVersion)
      if (!isOpenBotItemStatus(item.status)) {
        throw new BotItemError('item_closed', 'This item is closed.')
      }
      if (item.externalSync === externalSync) {
        return item
      }
      this.db
        .prepare('UPDATE items SET external_sync = ? WHERE uid = ?')
        .run(storedExternalSync(externalSync), uid)
      const fields = { externalSync: { from: item.externalSync, to: externalSync } }
      this.appendEvent(uid, 'edited', actor, { fields }, false, now)
      return this.requireItem(uid)
    })
  }

  protected writeExternalSyncChange(
    item: BotItemRecord,
    next: BotItemExternalSync | undefined,
    fields: Partial<Record<string, { from: string | null; to: string | null }>>
  ): void {
    if (next !== undefined && next !== item.externalSync) {
      fields.externalSync = { from: item.externalSync ?? 'inherit', to: next }
      this.db
        .prepare('UPDATE items SET external_sync = ? WHERE uid = ?')
        .run(storedExternalSync(next), item.uid)
    }
  }
}
