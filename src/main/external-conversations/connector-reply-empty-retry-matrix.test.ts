import { describe, expect, it, beforeEach, onTestFinished } from 'vitest'
import { replyHandoff } from './external-conversation-reply-handoff'
import { ConnectorReplyRecovery } from './external-conversation-reply-recovery'
import { applyJournalDomainDispatch } from '../native-chat/agent-session-journal/journal-domain-dispatch'
import { applyJournalDomainItem } from '../native-chat/agent-session-journal/journal-domain-item'
import { applyJournalDomainQueueCommand } from '../native-chat/agent-session-journal/journal-domain-queue-command'
import { applyJournalSqlOpenCommand } from '../native-chat/agent-session-journal/journal-sql-open-command'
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
import { structuredAgentSessionTurnReply } from '../../shared/agent-session/requests/structured-agent-session-turn-reply'
import { journalItemHasSideEffects } from '../../shared/agent-session/requests/tool-call-side-effects'
import { codexImageItemBody } from '../codex/structured/items/codex-image-item-translation'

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

  it('asks once after reads; the retry still empty, its words before a tool included, closes with no answer', async () => {
    const p = asking('accepted')
    admit(p.db, 'm1', asked('d1'))
    p.show([p.message('m1'), tool('item:t1', 40), ...p.turn('item:t1', 'm1', 'completed')])
    await liveEnd(p, 'item:t1', 'm1', false)
    expect(p.outcomes()).toEqual({ d1: { outcome: null } })
    admit(p.db, 'r1', asks[0]!)
    p.show([...p.items(), p.message('r1'), ...p.turn('item:t2', 'r1', 'completed')])
    await p.fillTurn({ ...solo, earlierProse: 'Let me check.', ...end('r1', 'item:t2') })
    await p.publish()
    expect(asks).toHaveLength(1)
    expect(p.outcomes()).toEqual({ d1: { outcome: 'no_answer', head: 'd1' } })
  })

  it('never holds a row an older build admitted: its own quiet rule fills it live', async () => {
    const p = asking('accepted')
    admit(p.db, 'm1', asked('d1'))
    p.db.prepare('UPDATE journal_connector_replies SET quiet_rule=NULL').run()
    p.show([p.message('m1'), ...p.turn('item:t1', 'm1', 'completed')])
    await liveEnd(p, 'item:t1', 'm1', false)
    expect([asks.length, p.outcomes().d1?.outcome]).toEqual([0, 'no_answer'])
  })

  it('never asks after a tool that may have acted; the thread hears so at once', async () => {
    const p = asking('accepted')
    admit(p.db, 'm1', asked('d1'))
    p.show([p.message('m1'), ...p.turn('item:t1', 'm1', 'completed')])
    await liveEnd(p, 'item:t1', 'm1', true)
    expect(asks).toHaveLength(0)
    expect(p.outcomes()).toEqual({ d1: { outcome: 'no_answer', head: 'd1', toolsRan: true } })
  })

  it.each([null, 'Write', 'Read'])(
    'answers with the saved image without retrying (trailing tool: %s)',
    async (trailingTool) => {
      const p = asking('accepted')
      admit(p.db, 'm1', asked('d1'))
      const key = 'item:t1'
      const image: AgentJournalRenderItem = {
        ...tool(key, 40),
        itemId: 'image-1',
        body: codexImageItemBody({
          id: 'image-1',
          type: 'imageGeneration',
          status: 'completed',
          savedPath: '/workspace/generated.png'
        })
      }
      const trailing = trailingTool
        ? [{ ...tool(key, 41), body: { ...call, name: trailingTool } }]
        : []
      const [turn] = p.turn(key, 'm1', 'completed')
      p.show([p.message('m1'), image, ...trailing, { ...turn!, sequence: 42, observedAt: 42 }])
      const { prose, botProse, toolsRan } = structuredAgentSessionTurnReply(p.items(), key)
      await p.fillTurn({
        ...solo,
        ...end('m1', key, toolsRan),
        prose: botProse,
        earlierProse: prose
      })
      expect([asks.length, p.outcomes()]).toEqual([
        0,
        { d1: { outcome: 'answered', prose: 'Generated image', head: 'd1' } }
      ])
    }
  )

  it('requires a completed generated image with a file path', () => {
    const path = '/workspace/image.png'
    const generation = { id: 'image-1', type: 'imageGeneration', status: 'completed' }
    const attachment: AgentJournalMessageItem = {
      kind: 'message',
      role: 'assistant',
      blocks: [{ type: 'image-ref', path }]
    }
    const displayOnly = [
      codexImageItemBody({ id: 'view-1', type: 'imageView', path }),
      codexImageItemBody({ ...generation, status: 'failed', savedPath: path }),
      codexImageItemBody({ ...generation, status: 'in_progress', savedPath: path }),
      codexImageItemBody(generation),
      codexImageItemBody({ ...generation, result: 'cG5n', savedPath: ' ' }),
      attachment,
      { ...attachment, role: 'user' as const },
      {
        ...attachment,
        blocks: [{ type: 'text' as const, text: '::orca-visual{file="chart.html"}' }]
      }
    ]
    const saved = codexImageItemBody({ ...generation, savedPath: path })
    expect([saved, ...displayOnly].map(journalItemHasSideEffects)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false
    ])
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

  it('at boot, a chat that posted into its thread keeps its earlier words out of the answer', async () => {
    const p = start({ bot: true, retry: { posted: true, send: send('accepted') } })
    admit(p.db, 'm1', asked('d1'))
    const said = p.turn('item:t1', 'm1', 'completed', 'Here it is.')
    p.show([p.message('m1'), ...said.slice(0, 1), tool('item:t1', 60), ...said.slice(1)])
    await p.recovery.boot()
    expect(asks).toHaveLength(0)
    expect(p.outcomes().d1?.outcome).toBe('no_answer')
  })

  it('never asks when the chat tried a post of its own in the turn', async () => {
    const p = start({ bot: true, retry: { posted: true, send: send('accepted') } })
    admit(p.db, 'm1', asked('d1'))
    p.show([p.message('m1'), ...p.turn('item:t1', 'm1', 'completed')])
    await p.fillTurn({ ...solo, earlierProse: 'Posting it.', ...end('m1') })
    expect(asks).toHaveLength(0)
    expect(p.outcomes()).toEqual({ d1: { outcome: 'no_answer', head: 'd1' } })
  })

  it('keeps the root’s answer when a child’s tool call lands after it', async () => {
    const p = start({ bot: true, continuationsSettled: Promise.resolve() })
    admit(p.db, 'm1', asked('d1'))
    const said = p.turn('item:t1', 'm1', 'completed', 'Here it is.')
    const child = { ...tool('item:t1', 60), agentId: 'sub-1' }
    p.show([p.message('m1'), ...said.slice(0, 1), child, ...said.slice(1)])
    await p.recovery.boot()
    expect(p.outcomes()).toEqual({
      d1: { outcome: 'answered', prose: 'Here it is.', head: 'd1' }
    })
  })

  it('never asks for a turn that answered more than its opener; its earlier words answer', async () => {
    const p = asking('accepted')
    const both = ['d1', 'd2'].map((id, at) => (admit(p.db, `m${at + 1}`, asked(id)), stampOf(id)))
    p.show([p.message('m1'), p.message('m2'), ...p.turn('item:t1', 'm1', 'completed')])
    await p.fillTurn({ ...ended, stamps: both, earlierProse: 'Done.', ...end('m1') })
    expect([asks.length, p.outcomes().d2?.prose]).toEqual([0, 'Done.'])
  })

  it('uses a new conversation head’s rule for fallback prose even with a legacy carried row', async () => {
    const p = start({ bot: true, continuationsSettled: Promise.resolve() })
    admit(p.db, 'm1', asked('d1', ['d2']))
    p.db
      .prepare("UPDATE journal_connector_replies SET quiet_rule=NULL WHERE delivery_id='d2'")
      .run()
    const stamps = [{ ...stampOf('d1'), carried: ['d2'] }]
    await p.fillTurn({ ...ended, stamps, earlierProse: 'Done. NO_REPLY', ...end('m1') })
    const answer = { outcome: 'answered', prose: 'Done.', head: 'd1' }
    expect(p.outcomes()).toEqual({ d1: answer, d2: answer })
  })

  it('closes under one answer when the ask is refused, with words from before its tool', async () => {
    const p = asking('refused')
    admit(p.db, 'm1', asked('d1', ['d2']))
    const said = p.turn('item:t1', 'm1', 'completed', 'Here it is.')
    p.show([p.message('m1'), ...said.slice(0, 1), tool('item:t1', 60), ...said.slice(1)])
    await p.fillTurn({ ...solo, stamps: [{ ...stampOf('d1'), carried: ['d2'] }], ...end('m1') })
    await p.publish()
    const closed = { outcome: 'answered', prose: 'Here it is.', head: 'd1' }
    expect([asks.length, p.outcomes()]).toEqual([1, { d1: closed, d2: closed }])
  })

  it('stays quiet when the ask is refused and its words before its tool were the quiet marker', async () => {
    const p = asking('refused')
    admit(p.db, 'm1', asked('d1', ['d2']))
    const said = p.turn('item:t1', 'm1', 'completed', 'NO_REPLY')
    p.show([p.message('m1'), ...said.slice(0, 1), tool('item:t1', 60), ...said.slice(1)])
    await p.fillTurn({ ...solo, stamps: [{ ...stampOf('d1'), carried: ['d2'] }], ...end('m1') })
    await p.publish()
    expect([asks.length, p.outcomes()]).toEqual([
      1,
      { d1: { outcome: 'quiet', head: 'd1' }, d2: { outcome: 'quiet', head: 'd2' } }
    ])
  })
})
