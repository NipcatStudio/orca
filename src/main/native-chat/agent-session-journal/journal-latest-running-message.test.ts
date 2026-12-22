import { expect, it } from 'vitest'
import { journalSqlReads } from './journal-sql-reads'
import { readJournalSqlPoint } from './journal-sql-point-read'
import { message, messageFixture, target } from './writing/journal-sql-message.test-fixture'

function seedText(
  seedItem: ReturnType<typeof messageFixture>['seedItem'],
  itemId: string,
  sequence: number,
  role: 'reasoning' | 'assistant',
  state: 'running' | 'completed',
  text: string
) {
  seedItem({
    itemId,
    revision: 1,
    sequence,
    observedAt: sequence,
    body: {
      kind: 'message',
      role,
      state,
      blocks: [{ type: 'text', text }]
    }
  })
}

it('reads the newest running message whole only while it fits maxChars', async () => {
  const { db, seedItem } = messageFixture()
  const reads = journalSqlReads(
    { point: async (request) => readJournalSqlPoint(db, request) },
    target.sessionId
  )
  seedText(seedItem, 'reasoning-old', 1, 'reasoning', 'completed', 'done thought')
  seedText(seedItem, 'reasoning-running', 2, 'reasoning', 'running', 'running thought 12345')
  seedText(seedItem, 'reasoning-newest', 3, 'reasoning', 'running', 'newest thought abcde')
  seedText(seedItem, 'assistant-running', 4, 'assistant', 'running', 'streaming answer')

  expect(await reads.latestRunningMessageText('reasoning', 100)).toBe('newest thought abcde')
  expect(await reads.latestRunningMessageText('reasoning', 5)).toBe('')
  expect(await reads.latestRunningMessageText('assistant', 100)).toBe('streaming answer')
  expect(await reads.latestRunningMessageText('reasoning', 0)).toBe('')
})

it('requires a complete chain of saved snapshots with matching lengths and content', async () => {
  const { db, commit } = messageFixture()
  const reads = journalSqlReads(
    { point: async (request) => readJournalSqlPoint(db, request) },
    target.sessionId
  )
  const read = () => reads.latestRunningMessageText('reasoning', 100)
  for (const text of [
    'newest thought abcde',
    'newest thought abcde +',
    'newest thought abcde + tail'
  ]) {
    const snapshot = message(text)
    await commit({ ...snapshot, body: { ...snapshot.body, role: 'reasoning', state: 'running' } })
  }
  expect(await read()).toBe('newest thought abcde + tail')
  db.exec('UPDATE journal_text_tail SET saved_chars=saved_chars-1 WHERE seq=2')
  expect(await read()).toBe('')
  db.exec("UPDATE journal_text_tail SET saved_chars=saved_chars+1, text=' -' WHERE seq=2")
  expect(await read()).toBe('')
  db.exec('DELETE FROM journal_text_tail WHERE seq=2')
  expect(await read()).toBe('')
})

it('fail-closes a too-long running message without reading its text into JS', async () => {
  const { db, seedItem } = messageFixture()
  const huge = 'x'.repeat(1_048_576)
  seedText(seedItem, 'reasoning-huge', 1, 'reasoning', 'running', huge)
  const measured: string[] = []
  const recordStrings = (value: unknown): void => {
    if (typeof value === 'string') {
      measured.push(value)
    } else if (Array.isArray(value)) {
      value.forEach(recordStrings)
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(recordStrings)
    }
  }
  const recordingDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'prepare') {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      }
      return (sql: string) => {
        const statement = target.prepare(sql)
        return new Proxy(statement, {
          get(stmtTarget, stmtProp, stmtReceiver) {
            const value = Reflect.get(stmtTarget, stmtProp, stmtReceiver)
            if (stmtProp === 'get' || stmtProp === 'all') {
              return (...args: unknown[]) => {
                const result = Reflect.apply(value, stmtTarget, args)
                recordStrings(result)
                return result
              }
            }
            return typeof value === 'function' ? value.bind(stmtTarget) : value
          }
        })
      }
    }
  })
  const reads = journalSqlReads(
    { point: async (request) => readJournalSqlPoint(recordingDb, request) },
    target.sessionId
  )
  expect(await reads.latestRunningMessageText('reasoning', 32_768)).toBe('')
  seedText(seedItem, 'reasoning-emoji', 2, 'reasoning', 'running', '😀'.repeat(20_000))
  expect(await reads.latestRunningMessageText('reasoning', 32_768)).toBe('')
  seedText(seedItem, 'reasoning-nul', 3, 'reasoning', 'running', `safe\0${huge}`)
  expect(await reads.latestRunningMessageText('reasoning', 32_768)).toBe('')
  expect(Math.max(...measured.map((value) => value.length))).toBeLessThan(1024)
})
