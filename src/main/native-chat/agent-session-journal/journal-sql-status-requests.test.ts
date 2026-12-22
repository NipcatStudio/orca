import { expect, it, vi } from 'vitest'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import Database from '../../sqlite/sync-database'
import type {
  AgentJournalItemBody,
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  agentJournalItemKey,
  agentJournalSubmissionKey
} from '../../../shared/agent-session/journal/agent-session-journal-item-key'
import { AGENT_SESSION_ITEM_WIRE_VERSION } from '../agent-session-wire/publication/history/agent-session-item-presentation-contract'
import { JOURNAL_DOMAIN_SCHEMA_001 } from './database/journal-domain-schema-001'
import { journalItemStatusMetadata } from './items/journal-item-status-metadata'
import { JournalSqlScope } from './chat-reads/journal-sql-scope'
import { JournalSqlStatusContext } from './status/journal-sql-status-context'
import { readJournalSqlRequestStatus } from './status/journal-sql-status-requests'
import { readJournalSqlStatusState } from './status/journal-sql-status-state'

type SeededRow = {
  itemId: string
  body: AgentJournalItemBody
  scope?: AgentJournalRenderItem['turnScope']
  turnItemId?: string | null
  prompt?: number
  observedAt?: number
  turnMarker?: boolean
  contextClear?: boolean
}

/** Rows take sequences 1..n in order. */
function readSeededChat<T>(
  rows: SeededRow[],
  read: (state: JournalSqlStatusContext) => T,
  submissions: AgentJournalSubmission[] = [],
  sessionId = 'chat'
): T {
  const db = new Database(':memory:')
  try {
    db.exec(JOURNAL_DOMAIN_SCHEMA_001)
    const insertItem = db.prepare(`INSERT INTO journal_items(
      session_id, epoch, item_id, ordinal, revision, sequence, sequence_index, owner_fence,
      root, kind, message_role, command_entry, lifecycle_state, assistant_prose, turn_scope_kind,
      prompt, turn_id, turn_item_id, turn_marker, context_clear, wire_version, payload_json
    ) VALUES(?, 'epoch',?,?,1,?,0,1,1,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    rows.forEach((row, index) => {
      const sequence = index + 1
      const item: AgentJournalRenderItem = {
        itemId: row.itemId,
        sequence,
        revision: 1,
        observedAt: row.observedAt ?? 0,
        body: row.body,
        turnScope: row.scope ?? { kind: 'thread' }
      }
      insertItem.run(
        sessionId,
        row.itemId,
        sequence,
        sequence,
        row.body.kind,
        ...journalItemStatusMetadata(item),
        row.prompt ?? 0,
        row.body.kind === 'turn' ? row.body.turnId : null,
        row.turnItemId ?? null,
        Number(row.turnMarker === true),
        Number(row.contextClear === true),
        AGENT_SESSION_ITEM_WIRE_VERSION,
        JSON.stringify(item)
      )
    })
    const insertSubmission = db.prepare(`INSERT INTO journal_submission_attempts(
      session_id, epoch, message_id, attempt_sequence, attempt_index, current, item_id, ordinal,
      submitted_at, accepted_sequence, fingerprint, dispatch_state, payload_json
    ) VALUES(?, 'epoch',?,?,0,1,?,?,?,?,?,'pending',?)`)
    submissions.forEach((submission, index) => {
      insertSubmission.run(
        sessionId,
        submission.clientMessageId,
        index + 1,
        agentJournalSubmissionKey(submission.clientMessageId),
        index + 1,
        submission.submittedAt,
        submission.acceptedSequence ?? null,
        submission.payloadFingerprint,
        JSON.stringify(submission)
      )
    })
    db.prepare(`INSERT INTO journal_chat_state(session_id,workspace_id,epoch,last_sequence,highest_fence)
      VALUES(?, 'workspace','epoch',?,1)`).run(sessionId, rows.length)
    return read(new JournalSqlStatusContext(new JournalSqlScope(db, sessionId, 'epoch')))
  } finally {
    db.close()
  }
}

function statusAfter(...texts: string[]) {
  const scope = { kind: 'turn', turnItemId: 'root' } as const
  return readSeededChat(
    [
      {
        itemId: 'root',
        scope,
        turnItemId: 'root',
        body: {
          kind: 'turn',
          turnId: 'root',
          state: 'completed',
          outcome: 'success',
          userItemId: 'ask'
        }
      },
      ...texts.map((text, index): SeededRow => ({
        itemId: agentJournalItemKey({
          provider: 'codex',
          threadId: 't',
          turnId: 'u',
          ordinal: index + 1
        }),
        scope,
        turnItemId: 'root',
        body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text }] }
      }))
    ],
    (state) => readJournalSqlRequestStatus(state)
  )
}

const sqlStatusState = (rows: SeededRow[], submissions?: AgentJournalSubmission[]) =>
  readSeededChat(rows, (state) => readJournalSqlStatusState(state), submissions)

const commandBody = (): AgentJournalItemBody => ({
  kind: 'message',
  role: 'user',
  blocks: [{ type: 'text', text: '/compact' }],
  command: { name: 'compact' }
})
const userBody = (text: string): AgentJournalItemBody => ({
  kind: 'message',
  role: 'user',
  blocks: [{ type: 'text', text }]
})
const pendingSubmission = (
  id: string,
  submittedAt: number,
  acceptedSequence: number
): AgentJournalSubmission => ({
  clientMessageId: id,
  fence: 1,
  payloadFingerprint: 'fp',
  dispatchState: 'pending',
  providerItemId: null,
  reason: null,
  submittedAt,
  resolvedAt: null,
  handoverRecorded: true,
  acceptedSequence
})
const clearBody = (): AgentJournalItemBody => ({
  kind: 'status',
  text: '',
  contextClear: { operationId: 'clear-1', afterFence: 1, clearedAt: 300 }
})

it('marks SQL command turns and pending command sends command-only across a clear', () => {
  const commandId = agentJournalSubmissionKey('c1')
  const running = sqlStatusState([
    { itemId: 'clear', body: clearBody(), contextClear: true },
    { itemId: commandId, body: commandBody() },
    {
      itemId: 'compact-turn',
      turnMarker: true,
      observedAt: 500,
      body: {
        kind: 'turn',
        turnId: 'compact:c1',
        state: 'running',
        userItemId: commandId,
        requestedAt: 500,
        startedAt: 500
      }
    }
  ])
  expect(running.latestRequest).toBeNull()
  expect(running.summary).toMatchObject({
    status: 'working',
    commandOnly: true,
    statusStartedAt: 500
  })

  const waiting = sqlStatusState(
    [
      { itemId: 'clear', body: clearBody(), contextClear: true },
      { itemId: commandId, body: commandBody() }
    ],
    [pendingSubmission('c1', 500, 2)]
  )
  expect(waiting.latestRequest).toBeNull()
  expect(waiting.summary).toMatchObject({
    status: 'working',
    commandOnly: true,
    statusStartedAt: 500
  })

  const realId = agentJournalSubmissionKey('r1')
  const real = sqlStatusState([
    { itemId: realId, body: userBody('More') },
    {
      itemId: 't2',
      turnMarker: true,
      observedAt: 600,
      body: {
        kind: 'turn',
        turnId: 't2',
        state: 'running',
        userItemId: realId,
        requestedAt: 600,
        startedAt: 600
      }
    }
  ])
  expect(real.summary.status).toBe('working')
  expect(real.summary.commandOnly).toBeUndefined()
})

const MARKER = '::browser-complete{title="Checked the browser settings"}'

it('previews the reply before a Codex browser completion marker', () => {
  expect(statusAfter('All set.', MARKER).lastAssistantMessage).toBe('All set.')
})

it('treats multi-block quiet markers as quiet and keeps quietAnswer across a newer outside user row', () => {
  const run = (rows: SeededRow[], sessionId = 'chat') =>
    readSeededChat(
      rows,
      (state) => readJournalSqlRequestStatus(state, undefined, true),
      [],
      sessionId
    )

  const turnScope = (turnItemId: string) => ({ kind: 'turn' as const, turnItemId })
  const turn = (
    id: string,
    userItemId = `u-${id}`,
    scope: AgentJournalRenderItem['turnScope'] = turnScope(id)
  ): SeededRow => ({
    itemId: id,
    turnItemId: id,
    scope,
    body: { kind: 'turn', turnId: id, state: 'completed', outcome: 'success', userItemId }
  })
  const reply = (id: string, turnItemId: string, ...texts: string[]): SeededRow => ({
    itemId: id,
    turnItemId,
    scope: turnScope(turnItemId),
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: texts.map((text) => ({ type: 'text' as const, text }))
    }
  })
  const prompt = (id: string, text: string, turnItemId: string | null = null): SeededRow => ({
    itemId: id,
    prompt: 1,
    turnItemId,
    scope: turnItemId ? turnScope(turnItemId) : { kind: 'thread' },
    body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text }] }
  })

  expect(
    run([
      turn('t1'),
      reply('a1', 't1', 'Earlier.'),
      turn('t2'),
      reply('a2', 't2', 'NO_REPLY', 'NO_REPLY')
    ])
  ).toMatchObject({ quietAnswer: true, lastAssistantMessage: 'Earlier.' })

  const outside = run([turn('t1'), reply('a1', 't1', 'NO_REPLY'), prompt('u2', 'Next mail')])
  expect(outside.quietAnswer).toBe(true)
  expect(outside.lastAssistantMessage).toBeUndefined()

  expect(
    run([turn('t1'), reply('a1', 't1', 'NO_REPLY'), prompt('u-s', 'Steer', 't1')]).quietAnswer
  ).toBeUndefined()
  expect(
    run([
      turn('t1'),
      reply('a1', 't1', 'NO_REPLY'),
      prompt('u-s', 'Steer', 't1'),
      prompt('u2', 'Mail')
    ]).quietAnswer
  ).toBeUndefined()

  // A skipped command turn (/compact) between the quiet turn and an outside user row must not mask t1.
  const afterCommand = run([
    turn('t1'),
    reply('a1', 't1', 'NO_REPLY'),
    {
      itemId: 'cmd-u',
      turnItemId: null,
      scope: { kind: 'thread' },
      body: {
        kind: 'message',
        role: 'user',
        blocks: [{ type: 'text', text: '/compact' }],
        command: { name: 'compact' }
      }
    },
    turn('cmd-t', 'cmd-u', { kind: 'thread' }),
    prompt('u2', 'Next mail')
  ])
  expect(afterCommand.quietAnswer).toBe(true)
  expect(afterCommand.lastAssistantMessage).toBeUndefined()

  const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
  try {
    const mailWake: SeededRow = {
      itemId: 'u-mail',
      prompt: 1,
      turnItemId: 't-mail',
      scope: turnScope('t-mail'),
      body: {
        kind: 'message',
        role: 'user',
        blocks: [{ type: 'text', text: 'Background mail' }],
        from: {
          kind: 'agent',
          senders: [
            {
              party: { address: 'worker-1', terminalHandle: null, orcaSessionId: null },
              name: 'Worker'
            }
          ],
          orchestration: null
        }
      }
    }
    const dirtySamples = [
      ['NO_REPLY力量\n', 'glued_slip'],
      [
        "NO_REPLYを進めた\nWait — caught myself before emitting! Let's output EXACTLY `NO_REPLY` with zero extra characters.NO_REPLY",
        'self_corrected_bookend'
      ],
      [
        'NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY`.NO_REPLY\n',
        'self_corrected_bookend'
      ],
      ['NO_REPLYrestore\nOutput strictly `NO_REPLY` only!NO_REPLY\n', 'self_corrected_bookend']
    ] as const
    for (const [index, [sample, matchKind]] of dirtySamples.entries()) {
      infoSpy.mockClear()
      const res = run([
        turn('t1'),
        reply('a1', 't1', 'Earlier.'),
        mailWake,
        turn('t-mail', 'u-mail'),
        reply(`a-dirty-${index}`, 't-mail', sample)
      ])
      expect(res).toMatchObject({ quietAnswer: true, lastAssistantMessage: 'Earlier.' })
      expect(res.directUserTurn).toBeUndefined()
      expect(infoSpy).toHaveBeenCalledWith('[bot-quiet-result] suppressed dirty-tail NO_REPLY', {
        surface: 'journal-status',
        matchKind,
        length: sample.length
      })
    }

    // Direct owner turn: quoting a dirty tail stays visible and sets directUserTurn; strict NO_REPLY stays quiet.
    infoSpy.mockClear()
    const directDirty = run([
      prompt('u-direct', '为什么会出现 NO_REPLY力量？', 't-direct'),
      turn('t-direct', 'u-direct'),
      reply('a-direct', 't-direct', 'NO_REPLY力量')
    ])
    expect(directDirty.quietAnswer).toBeUndefined()
    expect(directDirty.directUserTurn).toBe(true)
    expect(directDirty.lastAssistantMessage).toBe('NO_REPLY力量')
    expect(infoSpy).not.toHaveBeenCalled()

    const directStrict = run([
      prompt('u-direct-strict', 'Stay silent', 't-direct-strict'),
      turn('t-direct-strict', 'u-direct-strict'),
      reply('a-direct-strict', 't-direct-strict', 'NO_REPLY')
    ])
    expect(directStrict.quietAnswer).toBe(true)

    // P1-3: Bot group member sessions, usage-limit auto-continues, and agent CLI sends never set directUserTurn.
    const groupMemberQuiet = run(
      [
        prompt('u-group', 'Room message without from/origin', 't-group'),
        turn('t-group', 'u-group'),
        reply('a-group', 't-group', 'NO_REPLY力量\n')
      ],
      'bot-group-member-g1-b2'
    )
    expect(groupMemberQuiet.quietAnswer).toBe(true)
    expect(groupMemberQuiet.directUserTurn).toBeUndefined()

    const usageContinueQuiet = run([
      prompt('u-continue', NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE, 't-continue'),
      turn('t-continue', 'u-continue'),
      reply(
        'a-continue',
        't-continue',
        'NO_REPLYを進めた\nSTOP! Output literally ONLY `NO_REPLY`.NO_REPLY\n'
      )
    ])
    expect(usageContinueQuiet.quietAnswer).toBe(true)
    expect(usageContinueQuiet.directUserTurn).toBeUndefined()

    const agentCliRow: SeededRow = {
      itemId: 'u-agent-cli',
      prompt: 1,
      turnItemId: 't-agent-cli',
      scope: turnScope('t-agent-cli'),
      body: {
        kind: 'message',
        role: 'user',
        typedBy: { by: 'agent' },
        blocks: [{ type: 'text', text: 'Automated CLI follow-up' }]
      }
    }
    const agentCliQuiet = run([
      agentCliRow,
      turn('t-agent-cli', 'u-agent-cli'),
      reply(
        'a-agent-cli',
        't-agent-cli',
        'NO_REPLYrestore\nOutput strictly `NO_REPLY` only!NO_REPLY\n'
      )
    ])
    expect(agentCliQuiet.quietAnswer).toBe(true)
    expect(agentCliQuiet.directUserTurn).toBeUndefined()

    // P2-1: direct user turn with prose + trailing strict NO_REPLY keeps directUserTurn=true and intact prose.
    const directFallback = run([
      prompt('u-direct-fb', '为什么会出现 NO_REPLY力量？', 't-direct-fb'),
      turn('t-direct-fb', 'u-direct-fb'),
      reply('a-direct-fb-1', 't-direct-fb', 'NO_REPLY力量 是词表滑出导致的。'),
      reply('a-direct-fb-2', 't-direct-fb', 'NO_REPLY')
    ])
    expect(directFallback.quietAnswer).toBeUndefined()
    expect(directFallback.directUserTurn).toBe(true)
    expect(directFallback.lastAssistantMessage).toBe('NO_REPLY力量 是词表滑出导致的。')
  } finally {
    infoSpy.mockRestore()
  }
})
