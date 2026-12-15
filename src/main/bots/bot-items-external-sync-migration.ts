import type { SqliteMigration } from '../sqlite/sqlite-schema-write-floor'

const sql = 'ALTER TABLE items ADD COLUMN external_sync TEXT;'

export const BOT_ITEMS_EXTERNAL_SYNC_STEP: SqliteMigration = {
  raisesWriteFloor: false,
  sql,
  apply: (db) => {
    if (
      !db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'external_sync'").get()
    ) {
      db.exec(sql)
    }
  }
}
