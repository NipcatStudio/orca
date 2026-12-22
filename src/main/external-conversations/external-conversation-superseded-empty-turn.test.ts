import { describe, expect, it, onTestFinished } from 'vitest'
import {
  applyJournalDomainQueueCommand,
  type JournalDomainQueueOperation
} from '../native-chat/agent-session-journal/queued-messages/journal-domain-queue-command'
import { readJournalDomainQueuePauses } from '../native-chat/agent-session-journal/queued-messages/journal-domain-queue-reads'
import { conversationReplyFill } from './external-conversation-reply-fill'
import { replyHandoff } from './external-conversation-reply-handoff'
import { ConnectorReplyRecovery } from './external-conversation-reply-recovery'
import {
  LINK,
  SESSION_ID,
  openReportContinuationStore
} from './external-conversation-report-continuation.test-fixture'
import { resolveOriginTurnEnd } from './external-conversation-origin-turn-end'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type {
  AgentJournalMessageItem,
  AgentJournalRenderItem
} from '../../shared/agent-session/journal/agent-session-journal-types'
import {
  connectorReplyConversationKey,
  supersededEmptyConversations
} from '../../shared/agent-session/journal/journal-connector-reply-turn'
import { recordJournalConnectorReplies } from '../native-chat/agent-session-journal/connector-replies/journal-connector-replies'
import { endedTurn } from './external-conversation-ended-turn'
import type { ConversationChat } from './external-conversation-chat'
import {
  NOW,
  SLACK,
  admit,
  installReplyMatrix,
  start,
  submissionOf,
  target
} from './connector-reply-matrix.test-fixture'

installReplyMatrix()

const ACCOUNT = 'account-acct-1'
const THREAD_A = { source: 'slack', externalId: 'T_TEST:C_MAIN:1700000001.000001:U_HELPER' }
const THREAD_B = { source: 'slack', externalId: 'T_TEST:C_MAIN:1700000002.000002:U_HELPER' }

function messageBody(
  deliveryId: string,
  conversation: { source: string; externalId: string } = THREAD_A,
  directedSlack = false
): AgentJournalMessageItem {
  return {
    kind: 'message',
    role: 'user',
    blocks: [{ type: 'text', text: `request ${deliveryId}` }],
    origin: 'connector',
    connectorConversation: conversation,
    connectorDelivery: {
      account: ACCOUNT,
      conversation,
      deliveryId,
      ...(directedSlack ? { directedSlack: [{ deliveryId }] } : {})
    }
  }
}

function userItem(
  messageId: string,
  sequence: number,
  body: AgentJournalMessageItem,
  turnScope?: AgentJournalRenderItem['turnScope']
): AgentJournalRenderItem {
  return {
    itemId: agentJournalSubmissionKey(messageId),
    revision: 1,
    body,
    sequence,
    observedAt: NOW + sequence,
    ...(turnScope ? { turnScope } : {})
  }
}

function turnItem(
  turnId: string,
  openerMessageId: string,
  sequence: number,
  state: 'running' | 'completed'
): AgentJournalRenderItem {
  return {
    itemId: turnId,
    revision: 1,
    body: {
      kind: 'turn',
      turnId,
      userItemId: agentJournalSubmissionKey(openerMessageId),
      state,
      ...(state === 'completed'
        ? { outcome: 'success' as const, completedAt: NOW + sequence }
        : {}),
      startedAt: NOW + sequence - 1
    },
    sequence,
    observedAt: NOW + sequence
  }
}

function asChat(chat: ReturnType<typeof start>['chat']): ConversationChat {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: endedTurn uses only journalReads from ConversationChat.
  return chat as never
}

describe('superseded empty turn fallback', () => {
  function setup(directed = false) {
    const backing = openReportContinuationStore()
    onTestFinished(backing.close)
    const p = start({
      sessionId: SESSION_ID,
      bot: true,
      aliases: { echo: agentJournalSubmissionKey('mail') }
    })
    const links = [{ ...LINK, ...THREAD_A, createdAt: 1 }]
    const handoff = replyHandoff(
      () => p.chat,
      () => links,
      async () => ({
        pauses: async () => readJournalDomainQueuePauses(p.db, p.scope, null),
        mailOwed: undefined
      }),
      () => backing.orchDb
    )
    const journal = () => p.journal
    const filled = () => {}
    const fillTurn = conversationReplyFill(
      journal,
      filled,
      undefined,
      undefined,
      undefined,
      handoff
    )
    const recovery = new ConnectorReplyRecovery({
      chat: () => p.chat,
      journal,
      fillTurn,
      handoff,
      filled,
      hasSession: () => true,
      isBot: () => true,
      agentOf: () => ''
    })
    onTestFinished(() => recovery.dispose())
    const queue = (op: JournalDomainQueueOperation) => {
      p.db.exec('BEGIN IMMEDIATE')
      applyJournalDomainQueueCommand(p.db, '.', p.scope, op, NOW)
      p.db.exec('COMMIT')
    }
    const ask = messageBody('first', THREAD_A, directed)
    p.admit('m1', ask)
    const first: AgentJournalRenderItem[] = [
      p.message('m1'),
      {
        itemId: 'tool',
        revision: 1,
        sequence: 12,
        observedAt: NOW,
        body: { kind: 'tool-call', name: 'Write', input: {}, state: 'completed' },
        turnScope: { kind: 'turn', turnItemId: 't1' }
      },
      turnItem('t1', 'm1', 13, 'completed')
    ]
    p.show(first)
    const live = {
      sessionId: SESSION_ID,
      turnItemId: 't1',
      stamps: [ask.connectorDelivery!],
      outcome: 'success' as const,
      prose: '',
      bot: true,
      toolsRan: true,
      live: true as const,
      links: []
    }
    return { ...p, backing, recovery, queue, links, first, fillTurn, live }
  }

  it.each(['answer', 'withdraw', 'failed', 'empty', 'quiet', 'paused'])(
    'settles an attributed queued report once after %s',
    async (end) => {
      const p = setup()
      const body = p.backing.buildRealWorkerDoneBody(NOW + 12)
      p.queue({ kind: 'queue-insert', input: { messageId: 'card', body } })
      await p.fillTurn(p.live)
      await p.recovery.boot()
      expect(p.outcomes().first.outcome).toBeNull()
      if (end === 'withdraw') {
        p.queue({ kind: 'queue-withdraw', messageIds: ['card'] })
      } else if (end === 'paused') {
        p.queue({ kind: 'queue-hold', messageIds: ['card'], reason: 'provider_switch' })
      } else {
        p.admit('mail', body, 'card')
        const items = [...p.first, { ...p.message('mail'), sequence: 14 }]
        const accepted = submissionOf('mail', { queuedMessageId: 'card' })
        for (const dispatchState of ['pending', 'accepted'] as const) {
          p.show(items, [{ ...accepted, dispatchState }])
          await p.publish()
          expect(p.outcomes().first.outcome).toBeNull()
        }
        const next = (state: 'running' | 'failed' | 'completed', words?: string) =>
          p.show(
            [...items, ...p.turn('t2', 'mail', state, words, { userItemId: 'echo' })],
            [accepted]
          )
        next('running')
        await p.publish()
        expect(p.outcomes().first.outcome).toBeNull()
        next(
          end === 'failed' ? 'failed' : 'completed',
          end === 'empty' ? '' : end === 'quiet' ? 'NO_REPLY' : 'done'
        )
        if (end === 'answer') {
          const turn = await endedTurn(asChat(p.chat), SESSION_ID, 't2', {
            epoch: target.epoch,
            sequence: 99
          })
          const link = p.links[0]!
          const route = resolveOriginTurnEnd({
            turn,
            linked: { link, workspace: { worktreeId: 'work', sshHostId: null } },
            origin: 'local',
            paneKey: link.paneKey,
            ended: { turnId: NOW, at: NOW + 1 }
          })
          expect([route.reported, route.words('not-covered'), turn.stamps]).toEqual([
            true,
            'done',
            []
          ])
        }
      }
      await p.publish()
      await p.recovery.boot()
      expect(p.outcomes()).toEqual({
        first:
          end === 'answer'
            ? { outcome: 'unattributed', head: 'first' }
            : { outcome: 'no_answer', toolsRan: true, head: 'first' }
      })
    }
  )

  it.each([
    'related',
    'earlier dispatch',
    'later dispatch',
    'ambiguous second',
    'other mail',
    'home',
    'relinked',
    'ambiguous',
    'other account',
    'absorbed'
  ])('requires the original delivery and report lineage for %s', async (mode) => {
    const p = setup()
    const mail = p.backing.buildRealWorkerDoneBody(
      mode === 'earlier dispatch' ? NOW - 2000 : mode === 'later dispatch' ? NOW + 2000 : NOW + 12
    )
    if (mode === 'other mail') {
      mail.from = {
        ...mail.from!,
        senders: mail.from!.senders.map((sender) => ({ ...sender, toConversation: undefined }))
      }
    }
    if (mode === 'home') {
      p.links[0]!.bot = { kind: 'bot-chat', botId: 'b' }
    }
    if (mode === 'relinked') {
      Object.assign(p.links[0]!, THREAD_B)
    }
    if (mode === 'ambiguous') {
      p.links.push({ ...p.links[0]!, ...THREAD_B })
    }
    p.admit('mail', mail)
    const second = p.turn('t2', 'mail', 'completed', 'done')
    const other = messageBody('other', mode === 'other account' ? THREAD_A : THREAD_B)
    other.connectorDelivery!.account = 'other'
    p.admit('joined', other)
    const absorbed = { answeredInTurn: { via: 'steer' as const, turnItemId: 't1' } }
    const previous =
      mode === 'ambiguous second'
        ? [
            userItem('old', 1, messageBody('old', THREAD_B)),
            turnItem('old-turn', 'old', 2, 'completed')
          ]
        : []
    p.show(
      [...previous, ...p.first, p.message('joined'), p.message('mail'), ...second],
      [submissionOf('joined', absorbed), submissionOf('mail', mode === 'absorbed' ? absorbed : {})]
    )
    await p.fillTurn({ ...p.live, stamps: [...p.live.stamps, other.connectorDelivery!] })
    expect(p.outcomes().first.outcome).toBe(mode === 'related' ? 'unattributed' : 'no_answer')
    expect(p.outcomes().other.outcome).toBe('no_answer')
  })

  it('keeps the warning when the provider absorbed a steer after the first snapshot', async () => {
    const p = setup()
    const second = messageBody('second')
    p.admit('m2', second)
    const items = [...p.first, userItem('m2', 14, second, { kind: 'turn', turnItemId: 't1' })]
    p.show(items, [submissionOf('m2')])
    const initial = await endedTurn(asChat(p.chat), SESSION_ID, 't1', {
      epoch: target.epoch,
      sequence: 13
    })
    expect(initial.supersededEmpty?.size).toBe(1)
    p.show(items, [submissionOf('m2', { answeredInTurn: { via: 'steer', turnItemId: 't1' } })])
    await p.fillTurn({ ...p.live, supersededEmpty: initial.supersededEmpty })
    await p.recovery.boot()
    expect(p.outcomes().first).toEqual({ head: 'first', outcome: 'no_answer', toolsRan: true })
  })

  it('rechecks a delivery admitted after the first snapshot before its opener exists', async () => {
    const p = setup()
    const initial = await endedTurn(asChat(p.chat), SESSION_ID, 't1', {
      epoch: target.epoch,
      sequence: 13
    })
    p.admit('m2', messageBody('second'))
    const items = [...p.first, userItem('m2', 14, messageBody('second'))]
    p.show(items, [submissionOf('m2')])
    await p.fillTurn({ ...p.live, supersededEmpty: initial.supersededEmpty })
    p.show([...items, turnItem('t2', 'm2', 15, 'completed')])
    await p.recovery.boot()
    expect(p.outcomes()).toEqual({
      first: { outcome: 'unattributed', head: 'first' },
      second: { outcome: 'no_answer', head: 'second' }
    })
  })

  it('keeps a directed quiet reminder when a previous queued card already ran', async () => {
    const p = setup(true)
    const prior = messageBody('prior')
    recordJournalConnectorReplies(p.db, p.scope, 'prior-card', true, prior)
    const items = [
      userItem('old', 1, prior),
      turnItem('previous', 'old', 2, 'completed'),
      ...p.first.slice(0, -1),
      ...p.turn('t1', 'm1', 'completed', 'NO_REPLY')
    ]
    p.show(items, [submissionOf('old', { queuedMessageId: 'prior-card' })])
    const read = await endedTurn(asChat(p.chat), SESSION_ID, 't1', {
      epoch: target.epoch,
      sequence: 99
    })
    await p.fillTurn({
      ...p.live,
      prose: read.turnBotProse!,
      stamps: read.stamps!,
      startedMessageIds: read.startedMessageIds,
      nonLiveMessageIds: read.nonLiveMessageIds
    })
    expect(p.outcomes().first.outcome).toBe('no_answer')
  })

  it.each(['waiting', 'rejected', 'absorbed', 'newer refusal'])(
    'checks the latest attempt of a late card (%s)',
    async (mode) => {
      const p = setup()
      const initial = await endedTurn(asChat(p.chat), SESSION_ID, 't1', {
        epoch: target.epoch,
        sequence: 13
      })
      const body = messageBody('second')
      p.queue({ kind: 'queue-insert', input: { messageId: 'card', body } })
      if (mode !== 'waiting') {
        p.admit('send', body, 'card')
        const previous = mode === 'newer refusal'
        const items = [
          ...p.first,
          ...(previous ? [userItem('old', 14, body)] : []),
          userItem('send', 15, body)
        ]
        const sends = previous
          ? [
              submissionOf('old', {
                queuedMessageId: 'card',
                submittedSequence: 14,
                dispatchState: 'pending'
              })
            ]
          : []
        p.show(items, [
          ...sends,
          submissionOf('send', {
            queuedMessageId: 'card',
            submittedSequence: 15,
            ...(mode === 'absorbed'
              ? { answeredInTurn: { via: 'steer', turnItemId: 't1' } }
              : { dispatchState: 'rejected' })
          })
        ])
      }
      await p.fillTurn({
        ...p.live,
        startedMessageIds: initial.startedMessageIds,
        nonLiveMessageIds: initial.nonLiveMessageIds
      })
      expect(p.outcomes().first.outcome).toBe(mode === 'waiting' ? 'unattributed' : 'no_answer')
    }
  )

  it('suppresses Turn 1 when Turn 2 is already open past cursor.sequence, and still gives Turn 2 no_answer if Turn 2 also ends empty', async () => {
    const p = start({ bot: true })
    const b1 = messageBody('d1', THREAD_A, true)
    const b2 = messageBody('d2', THREAD_A, true)
    admit(p.db, 'm1', b1)
    admit(p.db, 'm2', b2)

    // Turn 1 closed at seq 3; Turn 2 opened at seq 5 (past Turn 1's cursor.sequence).
    p.show(
      [
        userItem('m1', 1, b1),
        turnItem('turn-1', 'm1', 3, 'completed'),
        userItem('m2', 4, b2),
        turnItem('turn-2', 'm2', 5, 'running')
      ],
      [submissionOf('m1'), submissionOf('m2')]
    )

    const read1 = await endedTurn(asChat(p.chat), target.sessionId, 'turn-1', {
      epoch: target.epoch,
      sequence: 3
    })
    await p.fillTurn({
      sessionId: target.sessionId,
      turnItemId: 'turn-1',
      stamps: read1.stamps ?? [],
      openerItemId: read1.opener?.itemId,
      outcome: 'success',
      prose: '',
      bot: true,
      supersededEmpty: read1.supersededEmpty,
      links: []
    })

    // Turn 2 now also completes empty with no further follow-up.
    p.show(
      [
        userItem('m1', 1, b1),
        turnItem('turn-1', 'm1', 3, 'completed'),
        userItem('m2', 4, b2),
        turnItem('turn-2', 'm2', 6, 'completed')
      ],
      [submissionOf('m1'), submissionOf('m2')]
    )
    const read2 = await endedTurn(asChat(p.chat), target.sessionId, 'turn-2', {
      epoch: target.epoch,
      sequence: 6
    })
    expect(read2.supersededEmpty).toBeUndefined()

    await p.fillTurn({
      sessionId: target.sessionId,
      turnItemId: 'turn-2',
      stamps: read2.stamps ?? [],
      openerItemId: read2.opener?.itemId,
      outcome: 'success',
      prose: '',
      bot: true,
      supersededEmpty: read2.supersededEmpty,
      links: []
    })

    expect(
      (await p.journal.read(target.sessionId)).map((r) => [r.deliveryId, r.fill?.outcome])
    ).toEqual([
      ['d1', 'unattributed'],
      ['d2', 'no_answer']
    ])
  })

  it('does NOT suppress no_answer when the follow-up was absorbed into Turn 1 via answeredInTurn, is from a different conversation, or Turn 1 wrote prose', async () => {
    const b1 = messageBody('d1', THREAD_A)
    const b2Same = messageBody('d2', THREAD_A)
    const b2Other = messageBody('d3', THREAD_B)

    // 1) Absorbed steer (answeredInTurn === turn-1) with no Turn 2 -> NOT superseded.
    const absorbed = supersededEmptyConversations(
      {
        items: [
          userItem('m1', 1, b1),
          userItem('m2', 2, b2Same, { kind: 'turn', turnItemId: 'turn-1' }),
          turnItem('turn-1', 'm1', 3, 'completed')
        ],
        submissions: [
          submissionOf('m1'),
          {
            ...submissionOf('m2'),
            answeredInTurn: { turnItemId: 'turn-1', via: 'steer' }
          }
        ]
      },
      'turn-1',
      agentJournalSubmissionKey('m1')
    )
    expect(absorbed.has(connectorReplyConversationKey(ACCOUNT, THREAD_A))).toBe(false)

    // 2) Follow-up from a different conversation (THREAD_B) does NOT suppress THREAD_A.
    const otherThread = supersededEmptyConversations(
      {
        items: [
          userItem('m1', 1, b1),
          userItem('m3', 2, b2Other, { kind: 'turn', turnItemId: 'turn-1' }),
          turnItem('turn-1', 'm1', 3, 'completed'),
          turnItem('turn-2', 'm3', 4, 'running')
        ],
        submissions: [submissionOf('m1'), { ...submissionOf('m3'), dispatchState: 'pending' }]
      },
      'turn-1',
      agentJournalSubmissionKey('m1')
    )
    expect(otherThread.has(connectorReplyConversationKey(ACCOUNT, THREAD_A))).toBe(false)
    expect(otherThread.has(connectorReplyConversationKey(ACCOUNT, THREAD_B))).toBe(true)

    // 3) Turn 1 with non-empty prose still resolves to answered even when supersededEmpty includes its conversation.
    const p = start({ bot: true })
    const bSlack = messageBody('d-prose', SLACK)
    admit(p.db, 'm-prose', bSlack)
    await p.fillTurn({
      sessionId: target.sessionId,
      turnItemId: 'turn-prose',
      stamps: [bSlack.connectorDelivery!],
      openerItemId: agentJournalSubmissionKey('m-prose'),
      outcome: 'success',
      prose: 'Partial answer from Turn 1.',
      bot: true,
      supersededEmpty: new Set([connectorReplyConversationKey(ACCOUNT, SLACK)]),
      links: []
    })
    const row = (await p.journal.read(target.sessionId)).find((r) => r.deliveryId === 'd-prose')
    expect(row?.fill?.outcome).toBe('answered')
    expect(row?.fill?.prose).toBe('Partial answer from Turn 1.')
  })

  it('does NOT let an already-run queued row from an earlier turn silence a later empty turn in conversationReplyFill', async () => {
    const p = start({ bot: true })
    const bEarlier = messageBody('d-earlier', THREAD_A, true)
    const bLater = messageBody('d-later', THREAD_A, true)
    // Queued request B kept queued=1 after running in Turn 1, and Turn 1's async fill has not finished yet.
    recordJournalConnectorReplies(p.db, target, 'card-earlier', true, bEarlier)
    admit(p.db, 'm-later', bLater)

    p.show(
      [
        userItem('s-earlier', 1, bEarlier),
        turnItem('turn-1', 's-earlier', 2, 'completed'),
        userItem('m-later', 3, bLater),
        turnItem('turn-2', 'm-later', 4, 'completed')
      ],
      [
        {
          ...submissionOf('s-earlier'),
          queuedMessageId: 'card-earlier',
          handoverRecorded: true,
          handedOverAt: NOW + 1,
          submittedSequence: 1
        },
        { ...submissionOf('m-later'), submittedSequence: 3 }
      ]
    )

    const read2 = await endedTurn(asChat(p.chat), target.sessionId, 'turn-2', {
      epoch: target.epoch,
      sequence: 4
    })
    expect(read2.startedMessageIds?.has('card-earlier')).toBe(true)

    await p.fillTurn({
      sessionId: target.sessionId,
      turnItemId: 'turn-2',
      stamps: read2.stamps ?? [],
      openerItemId: read2.opener?.itemId,
      outcome: 'success',
      prose: '',
      bot: true,
      supersededEmpty: read2.supersededEmpty,
      nonLiveMessageIds: read2.nonLiveMessageIds,
      startedMessageIds: read2.startedMessageIds,
      links: []
    })

    const rows = await p.journal.read(target.sessionId)
    expect(rows.find((r) => r.deliveryId === 'd-later')?.fill?.outcome).toBe('no_answer')
  })
})
