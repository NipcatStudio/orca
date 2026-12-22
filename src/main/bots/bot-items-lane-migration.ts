import type { SqliteMigration } from '../sqlite/sqlite-schema-write-floor'
import type SyncDatabase from '../sqlite/sync-database'
import type { LaneMoveDetails } from '../../shared/bots/bot-item-lane-move'
import type { BotItemSource } from './bot-items-schema'

export type BotItemReassignTarget =
  | { kind: 'bot'; botId: string; name: string | null; chatId?: string; source?: BotItemSource }
  | { kind: 'owner' }

export type BotItemReassignOptions = {
  note?: string
  expectedVersion?: number
  fromBotId?: string
  fromBotName?: string | null
  fromBotFolder?: string
}

export function updateItemLaneColumn(
  db: SyncDatabase,
  uid: string,
  from: string | null,
  to: string | null,
  details?: LaneMoveDetails
): Record<string, unknown> {
  db.prepare('UPDATE items SET lane_id = ? WHERE uid = ?').run(to, uid)
  return { from, to, ...details }
}

export const BOT_ITEMS_LANE_STEP: SqliteMigration = {
  raisesWriteFloor: true,
  apply: (db) => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'lane_id'").get()) {
      db.exec('ALTER TABLE items ADD COLUMN lane_id TEXT NULL')
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_items_owner_lane ON items(owner_bot_id, lane_id, status)'
    )
  },
  sql: `ALTER TABLE items ADD COLUMN lane_id TEXT NULL;
    CREATE INDEX idx_items_owner_lane ON items(owner_bot_id, lane_id, status);`
}
