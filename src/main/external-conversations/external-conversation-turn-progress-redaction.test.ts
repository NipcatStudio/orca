import { expect, it } from 'vitest'
import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import { journalSqlReads } from '../native-chat/agent-session-journal/journal-sql-reads'
import { readJournalSqlPoint } from '../native-chat/agent-session-journal/journal-sql-point-read'
import {
  messageFixture,
  target
} from '../native-chat/agent-session-journal/journal-sql-message.test-fixture'
import { ConversationTurnProgress } from './external-conversation-turn-progress'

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

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

it('omits a reasoning tail whose secret block crosses the old tail window', async () => {
  const { db, seedItem } = messageFixture()
  const secretBlock = [
    '-----BEGIN EXAMPLE KEY-----',
    ...Array.from({ length: 60 }, (_, index) => `benign block line ${index} ${'z'.repeat(24)}`),
    '-----END EXAMPLE KEY-----'
  ].join('\n')
  seedItem({
    itemId: 'reasoning-block',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'reasoning',
      state: 'running',
      blocks: [{ type: 'text', text: secretBlock }]
    }
  })
  const reads = journalSqlReads(
    { point: async (request) => readJournalSqlPoint(db, request) },
    target.sessionId
  )
  const events: unknown[] = []
  const progress = new ConversationTurnProgress({
    emit: (event) => events.push(event),
    readHookRow: () => row,
    toldTurn: () => TURN,
    linkedFor: () => link,
    progressFor: () => 'thinking',
    observeJournalPublications: () => () => {},
    latestRunningMessageText: (_sessionId, role, maxChars) =>
      reads.latestRunningMessageText(role, maxChars)
  })
  progress.observe(PANE)
  await flush()
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ kind: 'turn-progress', phase: 'thinking' })
  expect(events[0]).not.toHaveProperty('reasoningTail')
  expect(JSON.stringify(events)).not.toContain('benign block line')
})

it('omits the reasoning tail of a message past the scan bound', async () => {
  const { db, seedItem } = messageFixture()
  seedItem({
    itemId: 'reasoning-huge',
    revision: 1,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'message',
      role: 'reasoning',
      state: 'running',
      blocks: [{ type: 'text', text: 'y'.repeat(1_048_576) }]
    }
  })
  const reads = journalSqlReads(
    { point: async (request) => readJournalSqlPoint(db, request) },
    target.sessionId
  )
  const events: unknown[] = []
  const progress = new ConversationTurnProgress({
    emit: (event) => events.push(event),
    readHookRow: () => row,
    toldTurn: () => TURN,
    linkedFor: () => link,
    progressFor: () => 'thinking',
    observeJournalPublications: () => () => {},
    latestRunningMessageText: (_sessionId, role, maxChars) =>
      reads.latestRunningMessageText(role, maxChars)
  })
  progress.observe(PANE)
  await flush()
  expect(events).toHaveLength(1)
  expect(events[0]).not.toHaveProperty('reasoningTail')
})
