import { expect, it, vi } from 'vitest'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import Database from '../../sqlite/sync-database'
import type {
  AgentJournalItemBody,
  AgentJournalRenderItem
} from '../../../shared/agent-session/journal/agent-session-journal-types'
import { agentJournalItemKey } from '../../../shared/agent-session/journal/agent-session-journal-item-key'
import { AGENT_SESSION_ITEM_WIRE_VERSION } from '../agent-session-wire/publication/history/agent-session-item-presentation-contract'
import { JOURNAL_DOMAIN_SCHEMA_001 } from './database/journal-domain-schema-001'
import { journalItemStatusMetadata } from './journal-item-status-metadata'
import { JournalSqlScope } from './journal-sql-scope'
import { JournalSqlStatusContext } from './journal-sql-status-context'
import { readJournalSqlRequestStatus } from './journal-sql-status-requests'

function statusAfter(...texts: string[]) {
  const db = new Database(':memory:')
  try {
    db.exec(JOURNAL_DOMAIN_SCHEMA_001)
    const insert = db.prepare(`INSERT INTO journal_items(
      session_id, epoch, item_id, ordinal, revision, sequence, sequence_index, owner_fence,
      root, kind, message_role, command_entry, lifecycle_state, assistant_prose, turn_scope_kind,
      turn_id, turn_item_id, wire_version, payload_json
    ) VALUES('chat','epoch',?,?,1,?,0,1,1,?,?,?,?,?,?,?,'root',?,?)`)
    const bodies: AgentJournalItemBody[] = [
      { kind: 'turn', turnId: 'root', state: 'completed', outcome: 'success', userItemId: 'ask' },
      ...texts.map((text): AgentJournalItemBody => ({
        kind: 'message',
        role: 'assistant',
        blocks: [{ type: 'text', text }]
      }))
    ]
    bodies.forEach((body, index) => {
      const sequence = index + 1
      const itemId =
        index === 0
          ? 'root'
          : agentJournalItemKey({ provider: 'codex', threadId: 't', turnId: 'u', ordinal: index })
      const item: AgentJournalRenderItem = {
        itemId,
        sequence,
        revision: 1,
        observedAt: 0,
        body,
        turnScope: { kind: 'turn', turnItemId: 'root' }
      }
      insert.run(
        itemId,
        sequence,
        sequence,
        body.kind,
        ...journalItemStatusMetadata(item),
        body.kind === 'turn' ? body.turnId : null,
        AGENT_SESSION_ITEM_WIRE_VERSION,
        JSON.stringify(item)
      )
    })
    db.prepare(`INSERT INTO journal_chat_state(session_id,workspace_id,epoch,last_sequence,highest_fence)
      VALUES('chat','workspace','epoch',?,1)`).run(bodies.length)
    return readJournalSqlRequestStatus(
      new JournalSqlStatusContext(new JournalSqlScope(db, 'chat', 'epoch'))
    )
  } finally {
    db.close()
  }
}

const MARKER = '::browser-complete{title="Checked the browser settings"}'

it('previews the reply before a Codex browser completion marker', () => {
  expect(statusAfter('All set.', MARKER).lastAssistantMessage).toBe('All set.')
})

it('treats multi-block quiet markers as quiet and keeps quietAnswer across a newer outside user row', () => {
  type Row = {
    itemId: string
    prompt?: number
    turnItemId: string | null
    scope: AgentJournalRenderItem['turnScope']
    body: AgentJournalItemBody
  }
  const run = (rows: Row[], sessionId = 'chat') => {
    const db = new Database(':memory:')
    try {
      db.exec(JOURNAL_DOMAIN_SCHEMA_001)
      const insert = db.prepare(`INSERT INTO journal_items(
        session_id, epoch, item_id, ordinal, revision, sequence, sequence_index, owner_fence,
        root, kind, message_role, command_entry, lifecycle_state, assistant_prose, turn_scope_kind,
        prompt, turn_id, turn_item_id, wire_version, payload_json
      ) VALUES(?,'epoch',?,?,1,?,0,1,1,?,?,?,?,?,?,?,?,?,?,?)`)
      rows.forEach((row, index) => {
        const sequence = index + 1
        const item: AgentJournalRenderItem = {
          itemId: row.itemId,
          sequence,
          revision: 1,
          observedAt: 0,
          body: row.body,
          turnScope: row.scope
        }
        insert.run(
          sessionId,
          row.itemId,
          sequence,
          sequence,
          row.body.kind,
          ...journalItemStatusMetadata(item),
          row.prompt ?? 0,
          row.body.kind === 'turn' ? row.body.turnId : null,
          row.turnItemId,
          AGENT_SESSION_ITEM_WIRE_VERSION,
          JSON.stringify(item)
        )
      })
      db.prepare(`INSERT INTO journal_chat_state(session_id,workspace_id,epoch,last_sequence,highest_fence)
        VALUES(?,'folder:bot','epoch',?,1)`).run(sessionId, rows.length)
      return readJournalSqlRequestStatus(
        new JournalSqlStatusContext(new JournalSqlScope(db, sessionId, 'epoch')),
        undefined,
        true
      )
    } finally {
      db.close()
    }
  }

  const turnScope = (turnItemId: string) => ({ kind: 'turn' as const, turnItemId })
  const turn = (
    id: string,
    userItemId = `u-${id}`,
    scope: AgentJournalRenderItem['turnScope'] = turnScope(id)
  ): Row => ({
    itemId: id,
    turnItemId: id,
    scope,
    body: { kind: 'turn', turnId: id, state: 'completed', outcome: 'success', userItemId }
  })
  const reply = (id: string, turnItemId: string, ...texts: string[]): Row => ({
    itemId: id,
    turnItemId,
    scope: turnScope(turnItemId),
    body: {
      kind: 'message',
      role: 'assistant',
      blocks: texts.map((text) => ({ type: 'text' as const, text }))
    }
  })
  const prompt = (id: string, text: string, turnItemId: string | null = null): Row => ({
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
    const mailWake: Row = {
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

    const agentCliRow: Row = {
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
