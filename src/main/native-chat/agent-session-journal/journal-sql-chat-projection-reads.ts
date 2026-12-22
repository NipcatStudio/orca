import type Database from '../../sqlite/sync-database'
import { journalRowSizeExpression } from './maintenance/journal-domain-import-discard'
import { JOURNAL_EPOCH_TABLES } from './maintenance/journal-domain-maintenance'

/** Measures the same rows as background discard without reading their overflow payload pages. */
export function readJournalDomainChatBytes(
  db: Database.Database,
  sessionIds: readonly string[]
): [string, number][] {
  const totals = new Map(sessionIds.map((sessionId) => [sessionId, 0]))
  // NULL cannot match an ID here. Bucketing 1–32 IDs keeps all 15 tables within the statement cache.
  let width = 1
  while (width < sessionIds.length) {
    width *= 2
  }
  const ids =
    width === sessionIds.length
      ? sessionIds
      : [...sessionIds, ...Array<null>(width - sessionIds.length).fill(null)]
  const parameters = ids.map(() => '?').join(',')
  for (const { name, key, payload } of JOURNAL_EPOCH_TABLES) {
    const sizes = journalRowSizeExpression([
      'session_id',
      'epoch',
      ...(key ? key.split(',') : []),
      ...(payload ?? [])
    ])
    const rows = db
      .prepare(`SELECT session_id,SUM(${sizes}) AS bytes FROM ${name}
        WHERE session_id IN (${parameters}) GROUP BY session_id`)
      .all(...ids)
    for (const row of rows) {
      const id = String(row.session_id)
      totals.set(id, (totals.get(id) ?? 0) + Number(row.bytes))
    }
  }
  return [...totals]
}

/** Chats whose current history holds a message by this id, sent or queued. No index leads with it:
 *  callers read this once per run Orca lost track of, never per message. */
export function readMessageChats(db: Database.Database, messageId: string): string[] {
  const current = 'JOIN journal_chat_state c ON c.session_id=r.session_id AND c.epoch=r.epoch'
  return db
    .prepare(
      `SELECT r.session_id FROM journal_submission_attempts r ${current} WHERE r.message_id=?1 AND r.current=1
      UNION SELECT r.session_id FROM journal_queue_cards r ${current} WHERE r.message_id=?1`
    )
    .all(messageId)
    .map((row) => String(row.session_id))
}

/**
 * Whether a cleanup may delete the chat now: its rows are in this store (`copied`), it never had
 * any (`absent`), or an older Orca's copy of it is still being converted (`pending`).
 */
export function readJournalChatCopyState(
  db: Database.Database,
  sessionId: string
): 'copied' | 'absent' | 'pending' {
  const row = db.prepare('SELECT epoch FROM journal_chat_state WHERE session_id=?').get(sessionId)
  return !row ? 'absent' : row.epoch === null ? 'pending' : 'copied'
}
