import type SyncDatabase from '../sqlite/sync-database'
import type { BotItemExternalSync } from '#shared/bots/items/bot-items'
import type { BotItemRecord } from './items/bot-items-schema'
import { storedExternalSync } from './items/bot-item-version'

export function writeExternalSyncChange(
  db: SyncDatabase,
  item: BotItemRecord,
  next: BotItemExternalSync | undefined,
  fields: Partial<Record<string, { from: string | null; to: string | null }>>
): void {
  if (next !== undefined && next !== item.externalSync) {
    fields.externalSync = { from: item.externalSync ?? 'inherit', to: next }
    db.prepare('UPDATE items SET external_sync = ? WHERE uid = ?').run(
      storedExternalSync(next),
      item.uid
    )
  }
}
