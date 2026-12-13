import { describe, expect, it, vi } from 'vitest'
import type { JournalConnectorReplyRow } from '../../shared/agent-session/journal/journal-connector-reply'
import type {
  LocalChannelSendReplyInput,
  LocalChannelSendReplyResult
} from '../../shared/connectors/local-channel-contract'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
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
  sendReply: (reply: LocalChannelSendReplyInput) => Promise<LocalChannelSendReplyResult>
}): LocalChannelReplyOutbox {
  return new LocalChannelReplyOutbox({
    source: 'testchan',
    accounts: () => [ACCOUNT],
    journal: () => input.journal,
    sendReply: input.sendReply,
    replyId: ({ account, answerDeliveryId }) => `outbox:${account}:${answerDeliveryId}`,
    hostName: () => 'test-host'
  })
}

describe('LocalChannelReplyOutbox', () => {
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
})
