import type { JournalConnectorReplyRow } from '../../shared/agent-session/journal/journal-connector-reply'
import type {
  LocalChannelSendReplyInput,
  LocalChannelSendReplyResult
} from '../../shared/connectors/local-channel-contract'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import { notifyLocalLeaveLineTaken } from './external-conversation-leave-lines'
import { enforceLegacyDm } from './local-channel-dm-owner'
import { outcomeSentence } from '../connector-cloud/connector-reply-outcome-sentence'

const PAGE_ROWS = 200
const DEFAULT_RETRY_MS = 15_000

type FilledRow = JournalConnectorReplyRow & {
  fill: NonNullable<JournalConnectorReplyRow['fill']>
}

export type LocalChannelReplyOutboxDeps = {
  /** Answers only this channel's rows (a row carries its conversation's source). */
  source: string
  /** The `<source>:<accountId>` accounts this provider delivers, read fresh on every drain. */
  accounts: () => readonly string[]
  journal: () => ConnectorReplyJournal | null
  sendReply: (input: LocalChannelSendReplyInput) => Promise<LocalChannelSendReplyResult>
  /** The idempotency key the channel's send API dedupes on. */
  replyId: (key: { account: string; answerDeliveryId: string }) => string
  hostName: () => string
  onSettled?: (conversation: { source: string; externalId: string }) => void | Promise<void>
  dmOwner?: (
    row: JournalConnectorReplyRow
  ) => string | null | undefined | Promise<string | null | undefined>
  retryMs?: number
}

/**
 * Durable outbox drainer for locally connected channels. It consumes `journal_connector_replies`
 * (filled by `ExternalConversationSeam`, recovered after restart by `ConnectorReplyRecovery`),
 * sends each answer once with a stable idempotency key, and never retries a permanent failure, so
 * a channel that lost a chat does not loop forever.
 */
export class LocalChannelReplyOutbox {
  private running: Promise<void> | null = null
  private again = false
  private stopped = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly deps: LocalChannelReplyOutboxDeps) {}

  drain(): Promise<void> {
    if (this.stopped) {
      return Promise.resolve()
    }
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      do {
        this.again = false
        await this.drainOnce()
      } while (this.again && !this.stopped)
    })().finally(() => {
      this.running = null
    })
    return this.running
  }

  stop(): void {
    this.stopped = true
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private async drainOnce(): Promise<void> {
    const journal = this.deps.journal()
    if (!journal || this.stopped) {
      return
    }
    let needsRetry = false
    for (const account of this.deps.accounts()) {
      if (this.stopped) {
        return
      }
      const accountNeedsRetry = await this.drainAccount(journal, account).catch(
        (error: unknown) => {
          console.warn(`[${this.deps.source}] could not drain reply outbox`, error)
          return true
        }
      )
      needsRetry = needsRetry || accountNeedsRetry
    }
    if (needsRetry && !this.stopped) {
      this.scheduleRetry()
    }
  }

  private async drainAccount(journal: ConnectorReplyJournal, account: string): Promise<boolean> {
    let after: string | null = null
    let needsRetry = false
    for (;;) {
      let page: JournalConnectorReplyRow[]
      try {
        page = await journal.readOwed(account, after, PAGE_ROWS)
      } catch (error) {
        console.warn(`[${this.deps.source}] could not read reply outbox`, error)
        return true
      }
      if (this.stopped) {
        return needsRetry
      }
      after = page.at(-1)?.deliveryId ?? after
      const filled = page.filter(
        (row): row is FilledRow =>
          row.account === account &&
          row.conversation.source === this.deps.source &&
          row.fill !== undefined
      )
      for (const group of groupFilledRows(filled)) {
        if (this.stopped) {
          return needsRetry
        }
        const ok = await this.deliverGroup(journal, account, group)
        if (!ok) {
          needsRetry = true
        }
      }
      if (page.length < PAGE_ROWS) {
        return needsRetry
      }
    }
  }

  private async deliverGroup(
    journal: ConnectorReplyJournal,
    account: string,
    group: FilledRow[]
  ): Promise<boolean> {
    const first = group[0]
    if (!first) {
      return true
    }
    const { outcome, prose, answerDeliveryId, filledAt, turnStartedAt, toolsRan } = first.fill
    const conversation = {
      source: this.deps.source,
      externalId: first.conversation.externalId
    }
    const keys = group.map((row) => ({ account, deliveryId: row.deliveryId }))

    // Silent / superseded outcomes settle without posting anything to the channel.
    if (outcome === 'quiet' || outcome === 'unattributed' || outcome === 'stop_covered') {
      await journal.sent(keys)
      notifyLocalLeaveLineTaken(this.deps.source, conversation.externalId, turnStartedAt)
      await this.deps.onSettled?.(conversation)
      return true
    }

    // A carried delivery cannot change the route of the turn's answer.
    const head = group.find((row) => row.deliveryId === answerDeliveryId) ?? first
    const route = head.routeKind
    if (this.deps.dmOwner && route !== 'thread' && route !== 'explicit_target') {
      const resolved = await this.deps.dmOwner(head)
      const owner = route === 'default_dm' ? (resolved ?? null) : resolved
      if (this.stopped) {
        return true
      }
      if (owner !== undefined && owner !== first.sessionId) {
        const suppress = route === 'default_dm' || enforceLegacyDm()
        console.warn(
          `[${this.deps.source}][egress-guard] ${suppress ? 'suppressed' : 'allowing'} non-owner ${route ?? 'legacy'} reply`,
          { sessionId: first.sessionId, owner, answerDeliveryId }
        )
        if (suppress) {
          await journal.sent(keys)
          notifyLocalLeaveLineTaken(this.deps.source, conversation.externalId, turnStartedAt)
          await this.deps.onSettled?.(conversation)
          return true
        }
      }
    }

    const text =
      outcome === 'answered' && prose
        ? prose
        : outcomeSentence(outcome, this.deps.hostName(), toolsRan)

    let result: LocalChannelSendReplyResult
    try {
      result = await this.deps.sendReply({
        account,
        conversation,
        replyId: this.deps.replyId({ account, answerDeliveryId }),
        turnId: turnStartedAt ?? filledAt,
        text,
        ...(route ? { routeKind: route } : {}),
        answerDeliveryId
      })
    } catch (error) {
      if (this.stopped) {
        return true
      }
      console.warn(
        `[${this.deps.source}] could not send reply for ${conversation.externalId}; will retry`,
        { answerDeliveryId },
        error
      )
      return false
    }

    if (result.ok) {
      await journal.sent(keys)
      notifyLocalLeaveLineTaken(this.deps.source, conversation.externalId, turnStartedAt)
      await this.deps.onSettled?.(conversation)
      return true
    }

    // A permanent channel error (gone, not in chat, auth): settle so it never loops forever.
    if (result.permanent) {
      console.warn(
        `[${this.deps.source}] dropping reply for ${conversation.externalId} after permanent error: ${result.error}`
      )
      await journal.sent(keys)
      notifyLocalLeaveLineTaken(this.deps.source, conversation.externalId, turnStartedAt)
      await this.deps.onSettled?.(conversation)
      return true
    }

    console.warn(
      `[${this.deps.source}] reply for ${conversation.externalId} was not sent; will retry: ${result.error}`,
      { answerDeliveryId, status: result.status }
    )
    return false
  }

  private scheduleRetry(): void {
    if (this.stopped) {
      return
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.drain()
    }, this.deps.retryMs ?? DEFAULT_RETRY_MS)
    this.retryTimer.unref?.()
  }
}

function groupFilledRows(rows: readonly FilledRow[]): FilledRow[][] {
  const groups = new Map<string, FilledRow[]>()
  for (const row of rows) {
    const key = JSON.stringify([
      row.conversation.externalId,
      row.sessionId,
      row.fill.answerDeliveryId,
      row.fill.outcome,
      row.fill.turnStartedAt,
      row.fill.toolsRan
    ])
    const existing = groups.get(key)
    if (existing) {
      existing.push(row)
    } else {
      groups.set(key, [row])
    }
  }
  return [...groups.values()]
}
