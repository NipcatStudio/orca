import { expect, it } from 'vitest'
import { journalSqlReads } from './journal-sql-reads'
import { readJournalSqlPoint } from './journal-sql-point-read'
import { messageFixture, target } from './journal-sql-message.test-fixture'

it('reads only the newest running message tail for a role, bounded to maxChars', async () => {
  const { db, seedItem } = messageFixture()
  const reads = journalSqlReads(
    { point: async (request) => readJournalSqlPoint(db, request) },
    target.sessionId
  )
  const item = (
    itemId: string,
    sequence: number,
    role: 'reasoning' | 'assistant',
    state: 'running' | 'completed',
    text: string
  ) => ({
    itemId,
    revision: 1,
    sequence,
    observedAt: sequence,
    body: {
      kind: 'message' as const,
      role,
      state,
      blocks: [{ type: 'text' as const, text }]
    }
  })
  seedItem(item('reasoning-old', 1, 'reasoning', 'completed', 'done thought'))
  seedItem(item('reasoning-running', 2, 'reasoning', 'running', 'running thought 12345'))
  seedItem(item('reasoning-newest', 3, 'reasoning', 'running', 'newest thought abcde'))
  seedItem(item('assistant-running', 4, 'assistant', 'running', 'streaming answer'))

  expect(await reads.latestRunningMessageText('reasoning', 100)).toBe('newest thought abcde')
  expect(await reads.latestRunningMessageText('reasoning', 5)).toBe('abcde')
  expect(await reads.latestRunningMessageText('assistant', 100)).toBe('streaming answer')
  expect(await reads.latestRunningMessageText('reasoning', 0)).toBe('')

  db.prepare(`INSERT INTO journal_text_tail(session_id,epoch,item_id,seq,text,saved_chars,folded_chars,saved_hash,skeleton)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    target.sessionId,
    target.epoch,
    'reasoning-newest',
    2,
    ' + tail',
    18,
    18,
    'hash',
    '{}'
  )
  expect(await reads.latestRunningMessageText('reasoning', 100)).toBe('newest thought abcde + tail')
  expect(await reads.latestRunningMessageText('reasoning', 7)).toBe(' + tail')
})
