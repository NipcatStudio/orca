import { expect, it } from 'vitest'
import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import { journalSqlReads } from '../native-chat/agent-session-journal/journal-sql-reads'
import { readJournalSqlPoint } from '../native-chat/agent-session-journal/journal-sql-point-read'
import {
  message,
  messageFixture,
  target
} from '../native-chat/agent-session-journal/writing/journal-sql-message.test-fixture'
import {
  ConversationTurnProgress,
  type TurnProgressEvent
} from './external-conversation-turn-progress'

const PANE = 'pane-1'
const TURN = 1_000
const link = {
  link: {
    source: 'testchan',
    externalId: 'thread-1',
    paneKey: PANE,
    sessionId: target.sessionId
  },
  workspace: { worktreeId: 'wt-1' }
}
const row: Pick<AgentStatusIpcPayload, 'state' | 'mainAgent' | 'toolName' | 'toolInput'> = {
  state: 'working'
}

async function thinkingEvent(db: ReturnType<typeof messageFixture>['db']) {
  const reads = journalSqlReads(
    { point: async (request) => readJournalSqlPoint(db, request) },
    target.sessionId
  )
  const event = Promise.withResolvers<TurnProgressEvent>()
  const progress = new ConversationTurnProgress({
    emit: event.resolve,
    now: () => TURN,
    readHookRow: () => row,
    toldTurn: () => TURN,
    linkedFor: () => link,
    progressFor: () => 'thinking',
    observeJournalPublications: () => () => {},
    latestRunningMessageText: (_sessionId, role, maxChars) =>
      reads.latestRunningMessageText(role, maxChars)
  })
  progress.observe(PANE)
  try {
    return await event.promise
  } finally {
    progress.clear()
  }
}

it.each([
  ['a bearer value across lines', 'Bearer\nSYNTHETIC_DATA_ONLY'],
  [
    'a block spanning the old tail window',
    [
      '-----BEGIN EXAMPLE KEY-----',
      ...Array.from({ length: 60 }, (_, index) => `benign block line ${index} ${'z'.repeat(24)}`),
      '-----END EXAMPLE KEY-----'
    ].join('\n')
  ],
  ['a large message', 'y'.repeat(1_048_576)],
  ['a large suffix after NUL', `safe\0${'x'.repeat(1_048_576)}`],
  ['an oversized non-BMP message', '😀'.repeat(20_000)]
])('omits the reasoning tail for %s', async (_, text) => {
  const { db, seedItem } = messageFixture()
  seedItem({
    itemId: 'reasoning',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'reasoning',
      state: 'running',
      blocks: [{ type: 'text', text }]
    }
  })
  const event = await thinkingEvent(db)
  expect(event).toMatchObject({ kind: 'turn-progress', phase: 'thinking' })
  expect(event).not.toHaveProperty('reasoningTail')
})

it('omits a block split across three saved snapshots after a NUL', async () => {
  const { db, commit } = messageFixture()
  let text = 'z'.repeat(100)
  for (const suffix of [
    '\0\n-----BEGIN EXAMPLE KEY-----',
    '\npart1',
    '\nSYNTHETIC_DATA_ONLY\n-----END EXAMPLE KEY-----'
  ]) {
    text += suffix
    const snapshot = message(text)
    await commit({ ...snapshot, body: { ...snapshot.body, role: 'reasoning', state: 'running' } })
  }
  expect(db.prepare('SELECT count(*) AS n FROM journal_text_tail').get()?.n).toBe(2)
  const event = await thinkingEvent(db)
  expect(event).toMatchObject({ kind: 'turn-progress', phase: 'thinking' })
  expect(event).not.toHaveProperty('reasoningTail')
})
