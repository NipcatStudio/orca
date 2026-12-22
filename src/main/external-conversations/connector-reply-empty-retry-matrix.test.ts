import { describe, expect, it, beforeEach, onTestFinished } from 'vitest'
import { replyHandoff } from './external-conversation-reply-handoff'
import { ConnectorReplyRecovery } from './external-conversation-reply-recovery'
import { applyJournalDomainDispatch } from '../native-chat/agent-session-journal/dispatch/journal-domain-dispatch'
import { applyJournalDomainItem } from '../native-chat/agent-session-journal/items/journal-domain-item'
import { applyJournalDomainQueueCommand } from '../native-chat/agent-session-journal/queued-messages/journal-domain-queue-command'
import { applyJournalSqlOpenCommand } from '../native-chat/agent-session-journal/writing/journal-sql-open-command'
import { readJournalSqlPoint } from '../native-chat/agent-session-journal/journal-sql-point-read'
import { journalSqlReads } from '../native-chat/agent-session-journal/journal-sql-reads'
import { conversationReplyFill } from './external-conversation-reply-fill'
import {
  openReportContinuationStore,
  SESSION_ID
} from './external-conversation-report-continuation.test-fixture'

import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type {
  AgentJournalMessageItem,
  AgentJournalRenderItem
} from '../../shared/agent-session/journal/agent-session-journal-types'

import type { EmptyRetrySend } from './external-conversation-reply-empty-retry'

import { retryAskerOf } from './external-conversation-turn-ends'

import {
  NOW,
  installReplyMatrix,
  admit,
  asked,
  start,
  stampOf,
  submissionOf
} from './connector-reply-matrix.test-fixture'

// The empty-turn retry over the restart matrix's real journal, fill and recovery.

installReplyMatrix()

describe('an empty turn is asked once more, from its live end only', () => {
  const call = {
    kind: 'tool-call',
    name: 'Read',
    input: { file_path: 'a' },
    state: 'completed'
  } as const
  const tool = (key: string, at: number): AgentJournalRenderItem => ({
    itemId: `tool-${key}`,
    revision: 1,
    sequence: at,
    observedAt: at,
    body: call,
    turnScope: { kind: 'turn', turnItemId: key }
  })
  const asks: AgentJournalMessageItem[] = []
  const send =
    (result: Awaited<ReturnType<EmptyRetrySend>>): EmptyRetrySend =>
    async (_id, body) => {
      asks.push(body)
      return result
    }
  beforeEach(() => asks.splice(0))
  const asking = (result: Awaited<ReturnType<EmptyRetrySend>>) =>
    start({ bot: true, continuationsSettled: Promise.resolve(), retry: { send: send(result) } })
  const stamps = [stampOf('d1')]
  const ended = { sessionId: 'chat-1', stamps, prose: '', bot: true, links: [] }
  const solo = { ...ended, ...retryAskerOf(asked('d1'), stamps) }
  const end = (opener: string, key = 'item:t1', toolsRan = false) => ({
    turnItemId: key,
    openerItemId: agentJournalSubmissionKey(opener),
    outcome: 'success' as const,
    toolsRan,
    turnStartedAt: NOW,
    live: true as const
  })
  const liveEnd = (p: ReturnType<typeof start>, key: string, opener: string, toolsRan: boolean) =>
    p.fillTurn({ ...solo, ...end(opener, key, toolsRan) })

  it.each(['answered', 'empty', 'claimed'])(
    'preserves ownership across retry refusal, restart and live fill (%s)',
    async (result) => {
      const p = start({ sessionId: SESSION_ID, bot: true, retry: { send: send('accepted') } })
      p.admit('m1', asked('d1'))
      const first = [
        p.message('m1'),
        ...p.turn('t1', 'm1', 'completed').map((item) => ({ ...item, observedAt: NOW + 1000 }))
      ]
      p.show(first)
      const live = { ...solo, ...end('m1', 't1'), sessionId: SESSION_ID }
      await p.fillTurn(live)
      p.admit('retry', asks[0]!)
      const retry = p.message('retry')
      p.db.close()
      const r = start({ sessionId: SESSION_ID, bot: true })
      const backing = openReportContinuationStore()
      onTestFinished(backing.close)
      r.admit('mail', backing.buildRealWorkerDoneBody(NOW))
      const handoff = replyHandoff(
        () => r.chat,
        () => [{ ...stamps[0]!.conversation, createdAt: 1 }],
        async () => undefined,
        () => backing.orchDb
      )
      const recovery = new ConnectorReplyRecovery({
        chat: () => r.chat,
        journal: () => r.journal,
        fillTurn: r.fillTurn,
        handoff,
        isBot: () => true,
        hasSession: () => true,
        agentOf: () => '',
        filled: () => {}
      })
      onTestFinished(() => recovery.dispose())
      const items = [...first, retry, r.message('mail')]
      r.show(items)
      const show = (state: 'running' | 'completed') => {
        const report = r.turn(
          't2',
          'mail',
          state,
          state === 'completed' && result !== 'empty' ? 'done' : ''
        )
        r.show(
          [...items, ...report],
          [submissionOf('retry', { dispatchState: result === 'claimed' ? 'accepted' : 'rejected' })]
        )
      }
      show('running')
      await Promise.all([r.fillTurn(live), recovery.boot()])
      expect(r.outcomes().d1.outcome).toBeNull()
      show('completed')
      await r.publish()
      if (result === 'claimed') {
        expect(r.outcomes().d1.outcome).toBeNull()
        await r.fillTurn({ ...live, ...end('retry', 't3'), prose: 'mine' })
      }
      await recovery.boot()
      expect(r.outcomes().d1.outcome).toBe(
        result === 'answered' ? 'unattributed' : result === 'claimed' ? 'answered' : 'no_answer'
      )
    }
  )

  it.each([
    { held: true, mode: 'live', text: '' },
    { held: true, mode: 'live', text: 'done' },
    { held: false, mode: 'kept', text: 'done' },
    { held: false, mode: 'detached', text: '' },
    { held: true, mode: 'detached', text: '' },
    { held: false, mode: 'restart', text: '' },
    { held: true, mode: 'restart', text: '' }
  ])(
    'settles a consumed report across acceptance and opening ($mode, held=$held, reply="$text")',
    async ({ held, mode, text }) => {
      let p = start({ sessionId: SESSION_ID })
      const backing = openReportContinuationStore()
      onTestFinished(backing.close)
      const mail = backing.buildRealWorkerDoneBody(NOW)
      const write = <T>(change: () => T) => {
        p.db.exec('BEGIN IMMEDIATE')
        const result = change()
        p.db.exec('COMMIT')
        return result
      }
      const open = (kept = false) => {
        const { openRecovery } = write(() =>
          applyJournalSqlOpenCommand(
            p.db,
            '.',
            {
              target: { ...p.scope, ownerToken: 'owner' },
              operation: { kind: 'open', recover: kept ? 'keptWriter' : { fence: 1 } }
            },
            NOW
          )
        )
        expect(openRecovery.failures).toEqual([])
        const reads = journalSqlReads(
          { point: async (req) => readJournalSqlPoint(p.db, req) },
          SESSION_ID,
          mode === 'detached' ? undefined : openRecovery
        )
        const chat = { ...p.chat, journalReads: async () => reads }
        const handoff = replyHandoff(
          () => chat,
          () => [{ ...stamps[0]!.conversation, createdAt: 1 }],
          async () => undefined,
          () => backing.orchDb
        )
        const recovery = new ConnectorReplyRecovery({
          chat: () => chat,
          journal: () => p.journal,
          filled: () => {},
          isBot: () => true,
          hasSession: () => true,
          agentOf: () => '',
          fillTurn: conversationReplyFill(
            () => p.journal,
            () => {}
          ),
          handoff
        })
        return { recovery, reads }
      }
      let { recovery, reads } = open()
      onTestFinished(() => recovery.dispose())
      const accept = (clientMessageId: string) =>
        write(() =>
          applyJournalDomainDispatch(
            p.db,
            p.scope,
            {
              kind: 'dispatch',
              input: { clientMessageId, state: 'accepted', fence: 1, providerIdentity: null }
            },
            NOW
          )
        )
      const turn = (id: string, opener: string, done: boolean) =>
        write(() =>
          applyJournalDomainItem(
            p.db,
            p.scope,
            {
              kind: 'item',
              identity: { provider: 'orca', clientMessageId: id },
              body: {
                kind: 'turn',
                turnId: id,
                userItemId: agentJournalSubmissionKey(opener),
                startedAt: NOW,
                ...(done
                  ? { state: 'completed', outcome: 'success', completedAt: NOW + 100 }
                  : { state: 'running' })
              },
              options: { turnScope: { kind: 'thread' }, fence: 1 }
            },
            NOW + 100
          )
        )
      p.admit('ask', asked('d1'))
      accept('ask')
      turn('first', 'ask', true)
      if (held) {
        await p.journal.holdForRetry({
          keys: stamps,
          claims: [],
          cut: { turnId: agentJournalSubmissionKey('first'), kind: 'restart' },
          toolsRan: true
        })
      }
      write(() =>
        applyJournalDomainQueueCommand(
          p.db,
          '.',
          p.scope,
          { kind: 'queue-insert', input: { messageId: 'card', body: mail } },
          NOW
        )
      )
      const settle = async () => {
        await recovery.boot()
        return p.outcomes().d1.outcome
      }
      expect(await settle()).toBeNull()
      p.admit('report', mail, 'card')
      expect(await settle()).toBeNull()
      write(() =>
        applyJournalDomainDispatch(
          p.db,
          p.scope,
          {
            kind: 'dispatch',
            input: {
              clientMessageId: 'report',
              state: 'pending',
              fence: 1,
              turnScope: { kind: 'thread' }
            }
          },
          NOW
        )
      )
      expect(await settle()).toBeNull()
      accept('report')
      expect(await settle()).toBeNull()
      if (mode !== 'live') {
        recovery.dispose()
        p.db.close()
        p = start({ sessionId: SESSION_ID })
        ;({ recovery, reads } = open(mode === 'kept'))
        expect(await reads.submission('report')).toMatchObject({
          dispatchState: 'accepted',
          handedOverAt: NOW,
          queuedMessageId: 'card'
        })
        const report = await reads.operationWindow({
          itemIds: [agentJournalSubmissionKey('report')],
          includeWaitingCards: true
        })
        expect(report.waitingCards).toHaveLength(0)
        if (mode !== 'kept') {
          expect(await settle()).toBe(mode === 'restart' ? 'no_answer' : null)
          for (const id of ['a', 'b', 'c']) {
            p.admit(id, { kind: 'message', role: 'user', blocks: [{ type: 'text', text: id }] })
            accept(id)
            if (mode === 'detached' && id === 'a') {
              turn(`turn-${id}`, id, false)
              expect(await settle()).toBeNull()
            }
            turn(`turn-${id}`, id, true)
            expect(await settle()).toBe('no_answer')
          }
          expect(p.outcomes().d1).toEqual({
            outcome: 'no_answer',
            head: 'd1',
            ...(held && { toolsRan: true })
          })
          const owed = () => p.journal.readOwed(stamps[0]!.account, null, 5)
          expect(await owed()).toHaveLength(1)
          await p.journal.sent(stamps)
          await recovery.boot()
          expect(await owed()).toEqual([])
          return
        }
        p.admit('other', {
          kind: 'message',
          role: 'user',
          blocks: [{ type: 'text', text: 'other' }]
        })
        accept('other')
        turn('another', 'other', true)
        expect(await settle()).toBeNull()
      }
      turn('second', 'report', false)
      expect(await settle()).toBeNull()
      if (text) {
        write(() =>
          applyJournalDomainItem(
            p.db,
            p.scope,
            {
              kind: 'item',
              identity: { provider: 'orca', clientMessageId: 'reply' },
              body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text }] },
              options: {
                turnScope: { kind: 'turn', turnItemId: agentJournalSubmissionKey('second') },
                fence: 1
              }
            },
            NOW + 100
          )
        )
      }
      turn('second', 'report', true)
      await settle()
      await settle()
      expect(p.outcomes().d1).toEqual(
        text
          ? { outcome: 'unattributed', head: 'd1' }
          : { outcome: 'no_answer', head: 'd1', toolsRan: true }
      )
    }
  )

  it('keeps the action warning on an unclaimed refused retry after restart', async () => {
    const p = start()
    admit(p.db, 'm1', asked('d1'))
    await p.journal.holdForRetry({
      keys: stamps,
      claims: [],
      cut: { turnId: 't1', kind: 'restart' },
      toolsRan: true
    })
    const r = start({ bot: true })
    r.show([r.message('m1'), ...r.turn('t1', 'm1', 'completed')])
    await r.recovery.boot()
    expect(r.outcomes().d1).toEqual({ head: 'd1', outcome: 'no_answer', toolsRan: true })
  })

  it('never asks after a tool that may have acted; the thread hears so at once', async () => {
    const p = asking('accepted')
    admit(p.db, 'm1', asked('d1'))
    p.show([p.message('m1'), ...p.turn('item:t1', 'm1', 'completed')])
    await liveEnd(p, 'item:t1', 'm1', true)
    expect(asks).toHaveLength(0)
    expect(p.outcomes()).toEqual({ d1: { outcome: 'no_answer', head: 'd1', toolsRan: true } })
  })

  it('never asks for a turn found at boot; its words before its last tool still answer', async () => {
    const p = asking('accepted')
    admit(p.db, 'm1', asked('d1'))
    const said = p.turn('item:t1', 'm1', 'completed', 'Here it is.')
    p.show([p.message('m1'), ...said.slice(0, 1), tool('item:t1', 60), ...said.slice(1)])
    await p.recovery.boot()
    expect(asks).toHaveLength(0)
    expect(p.outcomes()).toEqual({ d1: { outcome: 'answered', prose: 'Here it is.', head: 'd1' } })
  })
})
