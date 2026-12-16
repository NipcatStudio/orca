import { describe, expect, it, vi } from 'vitest'
import {
  agentJournalItemKey,
  agentJournalSubmissionKey
} from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { connectorReplyTurnStamps } from '../../shared/agent-session/journal/journal-connector-reply-turn'
import type { LocalChannelSendReplyInput } from '../../shared/connectors/local-channel-contract'
import { applyJournalDomainDispatch } from '../native-chat/agent-session-journal/journal-domain-dispatch'
import { journalDomainSubmission } from '../native-chat/agent-session-journal/journal-domain-status-inputs'
import { JournalSqlScope } from '../native-chat/agent-session-journal/journal-sql-scope'
import { LocalChannelReplyOutbox } from './local-channel-reply-outbox'
import {
  NOW,
  admit,
  installReplyMatrix,
  start,
  submissionOf,
  target
} from './connector-reply-matrix.test-fixture'

installReplyMatrix()

const APP = 'cli_a95example'
const CHAT = 'oc_2ebexample'
const ACCOUNT = `testchan:${APP}`
const DM_HOME = { source: 'testchan', externalId: `${APP}:${CHAT}:dm` }
const DM_THREAD = { source: 'testchan', externalId: `${APP}:${CHAT}:om_rootf212b55` }
const GROUP_THREAD = { source: 'testchan', externalId: `${APP}:oc_group99:om_groupRoot` }
const TURN_MESSAGE_ID = 'turn-1'
const TURN_KEY = agentJournalItemKey({ provider: 'orca', clientMessageId: TURN_MESSAGE_ID })

type Conversation = { source: string; externalId: string }
type Delivery = {
  message: string
  id: string
  conversation: Conversation
  routeKind: 'thread' | 'default_dm'
}

function messageOf(
  deliveryId: string,
  conversation: Conversation,
  routeKind?: 'thread' | 'default_dm'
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
      localOutbox: true,
      ...(routeKind ? { routeKind } : {})
    }
  }
}

function outboxOf(p: ReturnType<typeof start>, posted: LocalChannelSendReplyInput[]) {
  return new LocalChannelReplyOutbox({
    source: 'testchan',
    accounts: () => [ACCOUNT],
    journal: () => p.journal,
    dmOwner: async () => target.sessionId,
    sendReply: async (reply) => {
      posted.push(reply)
      return { ok: true, status: 'posted' }
    },
    replyId: ({ account, answerDeliveryId }) => `outbox:${account}:${answerDeliveryId}`,
    hostName: () => 'test-host'
  })
}

function acceptDispatch(
  p: ReturnType<typeof start>,
  messageId: string,
  steeredInto?: { provider: 'orca'; clientMessageId: string }
): void {
  p.db.exec('BEGIN IMMEDIATE')
  try {
    applyJournalDomainDispatch(
      p.db,
      p.scope,
      {
        kind: 'dispatch',
        input: {
          clientMessageId: messageId,
          fence: 1,
          state: 'accepted',
          providerIdentity: null,
          ...(steeredInto ? { answeredInTurn: { turn: steeredInto, via: 'steer' as const } } : {})
        }
      },
      NOW
    )
    p.db.exec('COMMIT')
  } catch (error) {
    p.db.exec('ROLLBACK')
    throw error
  }
}

function realSubmission(p: ReturnType<typeof start>, messageId: string) {
  return journalDomainSubmission(
    new JournalSqlScope(p.db, target.sessionId, target.epoch),
    messageId
  )!
}

function restartWithRealDispatch(
  ended: 'completed' | 'interrupted' | 'unverifiable',
  prose?: string
): ReturnType<typeof start> {
  const before = start()
  admit(before.db, 'm-thread', messageOf('d1', DM_THREAD, 'thread'))
  admit(before.db, 'm-home', messageOf('d2', DM_HOME, 'default_dm'))
  before.db.close()

  const p = start({ continuationsSettled: Promise.resolve() })
  acceptDispatch(p, 'm-thread')
  acceptDispatch(p, 'm-home', { provider: 'orca', clientMessageId: TURN_MESSAGE_ID })
  const submissions = [realSubmission(p, 'm-thread'), realSubmission(p, 'm-home')]
  p.show([p.message('m-thread'), p.message('m-home')], submissions)
  const items = [...p.items(), ...p.turn(TURN_KEY, 'm-thread', ended, prose)]
  p.show(items, submissions)
  return p
}

async function fillLiveTurn(
  p: ReturnType<typeof start>,
  turnId: string,
  prose: string,
  deliveries: readonly Delivery[]
): Promise<void> {
  const opener = deliveries[0]!
  const submissions = deliveries.map(({ message }, index) =>
    submissionOf(message, {
      answeredInTurn: {
        turnItemId: turnId,
        via: index === 0 ? ('start' as const) : ('steer' as const)
      }
    })
  )
  p.show(
    deliveries.map(({ message }) => p.message(message)),
    submissions
  )
  const items = [...p.items(), ...p.turn(turnId, opener.message, 'completed', prose)]
  p.show(items, submissions)
  await p.fillTurn({
    sessionId: target.sessionId,
    turnItemId: turnId,
    stamps: connectorReplyTurnStamps({ items, submissions }, p.message(opener.message), turnId),
    openerItemId: agentJournalSubmissionKey(opener.message),
    outcome: 'success',
    prose,
    bot: false,
    links: [],
    turnStartedAt: NOW - 1_000
  })
}

describe('DM thread and home replies in one turn', () => {
  it.each([
    { name: 'thread first', order: ['thread', 'home'] as const },
    { name: 'home first', order: ['home', 'thread'] as const }
  ])(
    'answers only the thread ($name), settles the home silently and sends once',
    async ({ order }) => {
      const p = start()
      const deliveries: Delivery[] = order.map((kind, index) =>
        kind === 'thread'
          ? {
              message: `m-thread-${index}`,
              id: `d-thread-${index}`,
              conversation: DM_THREAD,
              routeKind: 'thread' as const
            }
          : {
              message: `m-home-${index}`,
              id: `d-home-${index}`,
              conversation: DM_HOME,
              routeKind: 'default_dm' as const
            }
      )
      for (const delivery of deliveries) {
        admit(
          p.db,
          delivery.message,
          messageOf(delivery.id, delivery.conversation, delivery.routeKind)
        )
      }

      await fillLiveTurn(p, 'item:t1', 'Thread answer.', deliveries)

      const homeId = deliveries.find((delivery) => delivery.routeKind === 'default_dm')!.id
      const threadId = deliveries.find((delivery) => delivery.routeKind === 'thread')!.id
      expect(p.outcomes()).toEqual({
        [threadId]: { outcome: 'answered', prose: 'Thread answer.', head: threadId },
        [homeId]: { outcome: 'unattributed', head: homeId }
      })

      const posted: LocalChannelSendReplyInput[] = []
      await outboxOf(p, posted).drain()
      expect(posted).toHaveLength(1)
      expect(posted[0]).toMatchObject({
        conversation: DM_THREAD,
        routeKind: 'thread',
        text: 'Thread answer.'
      })
      expect(await p.journal.read(target.sessionId)).toEqual([])
    }
  )

  it('sends a lone DM home delivery as before', async () => {
    const p = start()
    admit(p.db, 'm-home', messageOf('d-home', DM_HOME, 'default_dm'))
    await fillLiveTurn(p, 'item:t1', 'Home answer.', [
      { message: 'm-home', id: 'd-home', conversation: DM_HOME, routeKind: 'default_dm' }
    ])
    expect(p.outcomes()).toEqual({
      'd-home': { outcome: 'answered', prose: 'Home answer.', head: 'd-home' }
    })

    const posted: LocalChannelSendReplyInput[] = []
    await outboxOf(p, posted).drain()
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({
      conversation: DM_HOME,
      routeKind: 'default_dm',
      text: 'Home answer.'
    })
    expect(await p.journal.read(target.sessionId)).toEqual([])
  })

  it('dedupes each turn on its own and still sends a later lone home answer', async () => {
    const p = start()
    admit(p.db, 'm-thread', messageOf('d1', DM_THREAD, 'thread'))
    admit(p.db, 'm-home', messageOf('d2', DM_HOME, 'default_dm'))
    await fillLiveTurn(p, 'item:t1', 'First thread answer.', [
      { message: 'm-thread', id: 'd1', conversation: DM_THREAD, routeKind: 'thread' },
      { message: 'm-home', id: 'd2', conversation: DM_HOME, routeKind: 'default_dm' }
    ])

    admit(p.db, 'm-home-2', messageOf('d3', DM_HOME, 'default_dm'))
    const submissions = [
      submissionOf('m-home-2', {
        answeredInTurn: { turnItemId: 'item:t2', via: 'start' }
      })
    ]
    p.show([...p.items(), p.message('m-home-2')], submissions)
    const items = [...p.items(), ...p.turn('item:t2', 'm-home-2', 'completed', 'Second answer.')]
    p.show(items, submissions)
    await p.fillTurn({
      sessionId: target.sessionId,
      turnItemId: 'item:t2',
      stamps: connectorReplyTurnStamps({ items, submissions }, p.message('m-home-2'), 'item:t2'),
      openerItemId: agentJournalSubmissionKey('m-home-2'),
      outcome: 'success',
      prose: 'Second answer.',
      bot: false,
      links: [],
      turnStartedAt: NOW
    })

    expect(p.outcomes()).toEqual({
      d1: { outcome: 'answered', prose: 'First thread answer.', head: 'd1' },
      d2: { outcome: 'unattributed', head: 'd2' },
      d3: { outcome: 'answered', prose: 'Second answer.', head: 'd3' }
    })

    const posted: LocalChannelSendReplyInput[] = []
    await outboxOf(p, posted).drain()
    expect(posted.map(({ conversation }) => conversation)).toEqual([DM_THREAD, DM_HOME])
    expect(await p.journal.read(target.sessionId)).toEqual([])
  })

  it('does not suppress a DM home for a group thread in another chat', async () => {
    const p = start()
    admit(p.db, 'm-home', messageOf('d1', DM_HOME, 'default_dm'))
    admit(p.db, 'm-group', messageOf('d2', GROUP_THREAD, 'thread'))
    await fillLiveTurn(p, 'item:t1', 'Both chats answered.', [
      { message: 'm-home', id: 'd1', conversation: DM_HOME, routeKind: 'default_dm' },
      { message: 'm-group', id: 'd2', conversation: GROUP_THREAD, routeKind: 'thread' }
    ])
    expect(p.outcomes()).toEqual({
      d1: { outcome: 'answered', prose: 'Both chats answered.', head: 'd1' },
      d2: { outcome: 'answered', prose: 'Both chats answered.', head: 'd2' }
    })

    const posted: LocalChannelSendReplyInput[] = []
    await outboxOf(p, posted).drain()
    expect(posted.map(({ conversation }) => conversation)).toEqual([DM_HOME, GROUP_THREAD])
  })

  it('keeps the dedupe after a restart with a real opener and steered dispatch', async () => {
    const p = restartWithRealDispatch('completed', 'Recovered.')
    const opener = realSubmission(p, 'm-thread')
    const steered = realSubmission(p, 'm-home')
    expect(opener.answeredInTurn).toBeUndefined()
    expect(steered.answeredInTurn).toEqual({ turnItemId: TURN_KEY, via: 'steer' })

    await p.recovery.boot()
    expect(p.outcomes()).toEqual({
      d1: { outcome: 'answered', prose: 'Recovered.', head: 'd1' },
      d2: { outcome: 'unattributed', head: 'd2' }
    })

    const posted: LocalChannelSendReplyInput[] = []
    await outboxOf(p, posted).drain()
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({
      conversation: DM_THREAD,
      routeKind: 'thread',
      text: 'Recovered.'
    })
    expect(await p.journal.read(target.sessionId)).toEqual([])
  })

  it.each(['interrupted', 'unverifiable'] as const)(
    'keeps the thread notice and silences the home when recovery closes a real %s turn',
    async (ended) => {
      const p = restartWithRealDispatch(ended)
      const opener = realSubmission(p, 'm-thread')
      const steered = realSubmission(p, 'm-home')
      expect(opener.answeredInTurn).toBeUndefined()
      expect(steered.answeredInTurn).toEqual({ turnItemId: TURN_KEY, via: 'steer' })

      await p.recovery.boot()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(p.outcomes()).toEqual({
        d1: { outcome: 'interrupted', head: 'd1' },
        d2: { outcome: 'unattributed', head: 'd2' }
      })

      const posted: LocalChannelSendReplyInput[] = []
      await outboxOf(p, posted).drain()
      expect(posted).toHaveLength(1)
      expect(posted[0]).toMatchObject({ conversation: DM_THREAD, routeKind: 'thread' })
      expect(await p.journal.read(target.sessionId)).toEqual([])
    }
  )

  it('does not suppress a lone DM home delivery when recovery closes its cut turn', async () => {
    const before = start()
    admit(before.db, 'm-home', messageOf('d-home', DM_HOME, 'default_dm'))
    before.db.close()

    const p = start({ continuationsSettled: Promise.resolve() })
    acceptDispatch(p, 'm-home')
    const submissions = [realSubmission(p, 'm-home')]
    expect(submissions[0]?.answeredInTurn).toBeUndefined()
    p.show([p.message('m-home')], submissions)
    const items = [...p.items(), ...p.turn(TURN_KEY, 'm-home', 'interrupted')]
    p.show(items, submissions)
    await p.recovery.boot()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(p.outcomes()).toEqual({
      'd-home': { outcome: 'interrupted', head: 'd-home' }
    })

    const posted: LocalChannelSendReplyInput[] = []
    await outboxOf(p, posted).drain()
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ conversation: DM_HOME, routeKind: 'default_dm' })
    expect(await p.journal.read(target.sessionId)).toEqual([])
  })
})
