import { describe, expect, it, vi } from 'vitest'
import type { JournalConnectorReplyRow } from '../../shared/agent-session/journal/journal-connector-reply'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import type {
  LocalChannelSendReplyInput,
  LocalChannelSendReplyResult
} from '../../shared/connectors/local-channel-contract'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import {
  installLeaveLines,
  installedLeaveLines,
  leaveLines,
  THREAD_LEFT_LINE
} from './external-conversation-leave-lines'
import type { ExternalConversationLinkStore } from './external-conversation-links'
import { LocalChannelReplyOutbox } from './local-channel-reply-outbox'

const ACCOUNT = 'testchan:acct-1'

function filledRow(overrides: Partial<JournalConnectorReplyRow> = {}): JournalConnectorReplyRow {
  return {
    account: ACCOUNT,
    deliveryId: 'd-1',
    conversation: { source: 'testchan', externalId: 'room:1:root' },
    sessionId: 'sess-1',
    epoch: 'epoch-1',
    messageId: 'msg-1',
    queued: false,
    fill: {
      outcome: 'answered',
      answerDeliveryId: 'd-1',
      prose: 'All done.',
      filledAt: 1_000
    },
    ...overrides
  }
}

function journalOf(rows: readonly JournalConnectorReplyRow[]): {
  journal: ConnectorReplyJournal
  sent: ReturnType<typeof vi.fn>
} {
  const sent = vi.fn(async () => undefined)
  return {
    sent,
    journal: {
      read: async () => [...rows],
      readOwed: async (account, after) =>
        rows.filter((row) => row.account === account && (after === null || row.deliveryId > after)),
      fillOutcomes: async () => false,
      sent
    }
  }
}

function outboxOf(input: {
  journal: ConnectorReplyJournal
  dmOwner?: () => string | null
  sendReply: (reply: LocalChannelSendReplyInput) => Promise<LocalChannelSendReplyResult>
}): LocalChannelReplyOutbox {
  return new LocalChannelReplyOutbox({
    source: 'testchan',
    accounts: () => [ACCOUNT],
    journal: () => input.journal,
    sendReply: input.sendReply,
    dmOwner: input.dmOwner,
    replyId: ({ account, answerDeliveryId }) => `outbox:${account}:${answerDeliveryId}`,
    hostName: () => 'test-host'
  })
}

describe('LocalChannelReplyOutbox', () => {
  it('settles non-owner DM rows without suppressing a separately targeted answer', async () => {
    const { journal, sent } = journalOf([
      filledRow({ routeKind: 'default_dm' }),
      filledRow({
        deliveryId: 'd-2',
        routeKind: 'explicit_target',
        fill: { outcome: 'answered', answerDeliveryId: 'd-2', prose: 'Targeted.', filledAt: 1001 }
      })
    ])
    const posted: LocalChannelSendReplyInput[] = []
    await outboxOf({
      journal,
      dmOwner: () => 'main',
      sendReply: async (reply) => {
        posted.push(reply)
        return { ok: true, status: 'posted' }
      }
    }).drain()
    expect(posted.map((reply) => reply.routeKind)).toEqual(['explicit_target'])
    expect(sent.mock.calls).toEqual([
      [[{ account: ACCOUNT, deliveryId: 'd-1' }]],
      [[{ account: ACCOUNT, deliveryId: 'd-2' }]]
    ])
  })

  it('does not silently discard default DMs when a provider has no owner resolver', async () => {
    const { journal } = journalOf([filledRow({ routeKind: 'default_dm' })])
    const posted: string[] = []
    await outboxOf({
      journal,
      sendReply: async (reply) => {
        posted.push(reply.replyId)
        return { ok: true, status: 'posted' }
      }
    }).drain()
    expect(posted).toEqual(['outbox:testchan:acct-1:d-1'])
  })

  it('sends one answer when a turn took two differently routed deliveries', async () => {
    const { journal } = journalOf([
      filledRow({ routeKind: 'default_dm' }),
      filledRow({ deliveryId: 'd-2', routeKind: 'explicit_target' })
    ])
    const posted: string[] = []
    await outboxOf({
      journal,
      dmOwner: () => 'sess-1',
      sendReply: async (reply) => {
        posted.push(reply.replyId)
        return { ok: true, status: 'posted' }
      }
    }).drain()
    expect(posted).toEqual(['outbox:testchan:acct-1:d-1'])
  })

  it('observes legacy non-owners unless enforcement is enabled, without filtering threads', async () => {
    const { journal } = journalOf([
      filledRow(),
      filledRow({
        deliveryId: 'd-2',
        routeKind: 'thread',
        fill: { outcome: 'answered', answerDeliveryId: 'd-2', prose: 'Thread.', filledAt: 1001 }
      })
    ])
    const posted: LocalChannelSendReplyInput[] = []
    const outbox = outboxOf({
      journal,
      dmOwner: () => 'main',
      sendReply: async (reply) => {
        posted.push(reply)
        return { ok: true, status: 'posted' }
      }
    })
    try {
      vi.stubEnv('ORCA_DM_EGRESS_LEGACY_MODE', undefined)
      await outbox.drain()
      vi.stubEnv('ORCA_DM_EGRESS_LEGACY_MODE', 'enforce')
      await outbox.drain()
    } finally {
      vi.unstubAllEnvs()
    }
    expect(posted.map((reply) => reply.routeKind)).toEqual([undefined, 'thread', 'thread'])
  })

  it('sends only the thread row and clears its silent DM home row for the same turn', async () => {
    const { journal, sent } = journalOf([
      filledRow({
        deliveryId: 'd-1',
        routeKind: 'default_dm',
        conversation: { source: 'testchan', externalId: 'app:oc_1:dm' },
        fill: { outcome: 'unattributed', answerDeliveryId: 'd-1', filledAt: 1_000 }
      }),
      filledRow({
        deliveryId: 'd-2',
        routeKind: 'thread',
        conversation: { source: 'testchan', externalId: 'app:oc_1:om_root' },
        fill: {
          outcome: 'answered',
          answerDeliveryId: 'd-2',
          prose: 'Thread only.',
          filledAt: 1_000
        }
      })
    ])
    const posted: LocalChannelSendReplyInput[] = []
    await outboxOf({
      journal,
      sendReply: async (reply) => {
        posted.push(reply)
        return { ok: true, status: 'posted' }
      }
    }).drain()
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({
      conversation: { source: 'testchan', externalId: 'app:oc_1:om_root' },
      routeKind: 'thread',
      text: 'Thread only.'
    })
    expect(sent.mock.calls).toEqual([
      [[{ account: ACCOUNT, deliveryId: 'd-1' }]],
      [[{ account: ACCOUNT, deliveryId: 'd-2' }]]
    ])
  })

  it('sends an owed answer once with the channel’s idempotency key, then settles it', async () => {
    const { journal, sent } = journalOf([filledRow()])
    const sendReply = vi.fn(async (_reply: LocalChannelSendReplyInput) => ({
      ok: true as const,
      status: 'posted' as const
    }))

    await outboxOf({ journal, sendReply }).drain()

    expect(sendReply).toHaveBeenCalledTimes(1)
    expect(sendReply.mock.calls[0]?.[0]).toMatchObject({
      conversation: { source: 'testchan', externalId: 'room:1:root' },
      account: 'testchan:acct-1',
      replyId: 'outbox:testchan:acct-1:d-1',
      text: 'All done.',
      answerDeliveryId: 'd-1'
    })
    expect(sent).toHaveBeenCalledWith([{ account: ACCOUNT, deliveryId: 'd-1' }])
  })

  it('settles a quiet outcome without posting anything to the channel', async () => {
    const { journal, sent } = journalOf([
      filledRow({ fill: { outcome: 'quiet', answerDeliveryId: 'd-1', filledAt: 1_000 } })
    ])
    const sendReply = vi.fn(async (_reply: LocalChannelSendReplyInput) => ({
      ok: true as const,
      status: 'posted' as const
    }))

    await outboxOf({ journal, sendReply }).drain()

    expect(sendReply).not.toHaveBeenCalled()
    expect(sent).toHaveBeenCalledTimes(1)
  })

  it('settles a permanent failure so a lost chat never loops, and keeps a transient one owed', async () => {
    const permanent = journalOf([filledRow()])
    const permanentSend = vi.fn(async (_reply: LocalChannelSendReplyInput) => ({
      ok: false as const,
      error: 'chat gone',
      status: 404,
      permanent: true
    }))
    await outboxOf({ journal: permanent.journal, sendReply: permanentSend }).drain()
    expect(permanent.sent).toHaveBeenCalledTimes(1)

    const transient = journalOf([filledRow()])
    const transientSend = vi.fn(async (_reply: LocalChannelSendReplyInput) => ({
      ok: false as const,
      error: 'try later',
      status: 503
    }))
    const outbox = outboxOf({ journal: transient.journal, sendReply: transientSend })
    await outbox.drain()
    outbox.stop()
    expect(transient.sent).not.toHaveBeenCalled()
  })

  it('keeps a reply owed when sendReply throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const { journal, sent } = journalOf([filledRow()])
      const sendReply = vi.fn(async () => {
        throw new Error('worker crashed')
      })
      const outbox = outboxOf({ journal, sendReply })
      await expect(outbox.drain()).resolves.toBeUndefined()
      outbox.stop()
      expect(sent).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('leaves other sources’ and other accounts’ rows alone', async () => {
    const { journal, sent } = journalOf([
      filledRow({ conversation: { source: 'slack', externalId: 'T1:C1:root' } }),
      filledRow({ account: 'testchan:acct-2', deliveryId: 'd-2' })
    ])
    const sendReply = vi.fn(async (_reply: LocalChannelSendReplyInput) => ({
      ok: true as const,
      status: 'posted' as const
    }))

    await outboxOf({ journal, sendReply }).drain()

    expect(sendReply).not.toHaveBeenCalled()
    expect(sent).not.toHaveBeenCalled()
  })

  it('wakes pending plugin leave-thread confirmations immediately on afterTurnEnd and outbox settlement', async () => {
    const turnId = 42
    const link: ExternalConversationLink = {
      source: 'testchan',
      externalId: 'room:1:root',
      paneKey: 'pane-1',
      sessionId: 'sess-1',
      agent: 'claude',
      bot: { kind: 'bot', botId: 'bot-1' },
      muted: true,
      leaveLine: turnId,
      createdAt: 1_000
    }
    const store: ExternalConversationLinkStore = {
      getAllWorktreeMeta: () => ({ 'wt-1': { externalConversations: [link] } }),
      getWorktreeMeta: () => ({ externalConversations: [link] }),
      getRepos: () => [],
      setWorktreeMeta: (_target, patch) => {
        const next = patch.externalConversations?.[0]
        if (next) {
          Object.assign(link, next)
          if (next.leaveLine === undefined) {
            delete link.leaveLine
          }
        }
      }
    }
    let answerOwed = true
    const scheduledDelays: number[] = []
    const postedLeaveLines: string[] = []
    const prev = installedLeaveLines()
    const lines = leaveLines({
      store,
      cloud: () => null,
      localChannels: () => ({
        get: (source) =>
          source === 'testchan'
            ? {
                source: 'testchan',
                status: async () => null,
                act: async () => ({
                  ok: false,
                  refusal: 'unsupported',
                  message: 'unsupported'
                }),
                react: async () => ({ ok: false, error: 'unsupported' }),
                sendReply: async (input) => {
                  postedLeaveLines.push(input.text)
                  return { ok: true, status: 'posted' }
                }
              }
            : null
      }),
      answerPending: async () => answerOwed,
      setTimer: (_run, ms) => {
        scheduledDelays.push(ms)
      }
    })
    installLeaveLines(lines)
    try {
      // Unwatched afterTurnEnd must call post immediately rather than scheduling the 10-minute ENDING_MS fallback.
      lines.afterTurnEnd(link, turnId, true)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(scheduledDelays).toEqual([15_000])
      expect(postedLeaveLines).toEqual([])

      // Once the outbox finishes sending and settles the turn reply, notifyLocalLeaveLineTaken wakes post immediately.
      const { journal } = journalOf([
        filledRow({
          fill: {
            outcome: 'answered',
            answerDeliveryId: 'd-1',
            prose: 'Done.',
            filledAt: 1_000,
            turnStartedAt: turnId
          }
        })
      ])
      await outboxOf({
        journal,
        sendReply: async () => {
          answerOwed = false
          return { ok: true, status: 'posted' }
        }
      }).drain()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(postedLeaveLines).toEqual([THREAD_LEFT_LINE])
      expect(scheduledDelays).toEqual([15_000])
    } finally {
      installLeaveLines(prev)
    }
  })

  it('wakes pending leave-thread confirmations on quiet, permanent error, and suppressed non-owner DM settlements', async () => {
    const cases: {
      name: string
      row: JournalConnectorReplyRow
      dmOwner?: () => string | null
      sendReply: (reply: LocalChannelSendReplyInput) => Promise<LocalChannelSendReplyResult>
    }[] = [
      {
        name: 'quiet',
        row: filledRow({
          fill: { outcome: 'quiet', answerDeliveryId: 'd-1', filledAt: 1_000, turnStartedAt: 7 }
        }),
        sendReply: async () => ({ ok: true, status: 'posted' })
      },
      {
        name: 'permanent',
        row: filledRow({
          fill: {
            outcome: 'answered',
            answerDeliveryId: 'd-1',
            prose: 'Gone.',
            filledAt: 1_000,
            turnStartedAt: 7
          }
        }),
        sendReply: async () => ({ ok: false, error: 'gone', status: 404, permanent: true })
      },
      {
        name: 'suppressed-dm',
        row: filledRow({
          routeKind: 'default_dm',
          fill: {
            outcome: 'answered',
            answerDeliveryId: 'd-1',
            prose: 'Skip.',
            filledAt: 1_000,
            turnStartedAt: 7
          }
        }),
        dmOwner: () => 'other',
        sendReply: async () => ({ ok: true, status: 'posted' })
      }
    ]
    const prev = installedLeaveLines()
    try {
      for (const testCase of cases) {
        const turnEndsTaken = vi.fn()
        installLeaveLines({
          owed: () => true,
          outdated: () => false,
          post: () => {},
          ending: () => {},
          afterTurnEnd: () => {},
          turnEndsTaken,
          resume: () => {}
        })
        const { journal } = journalOf([testCase.row])
        await outboxOf({
          journal,
          dmOwner: testCase.dmOwner,
          sendReply: testCase.sendReply
        }).drain()
        expect(turnEndsTaken, testCase.name).toHaveBeenCalledWith([
          {
            kind: 'reply',
            conversation: { source: 'testchan', externalId: 'room:1:root' },
            turnId: 7
          }
        ])
      }
    } finally {
      installLeaveLines(prev)
    }
  })
})
