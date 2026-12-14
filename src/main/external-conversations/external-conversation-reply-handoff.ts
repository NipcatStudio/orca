import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import { isRootAgentJournalItem } from '../../shared/agent-session/journal/agent-session-journal-producer'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { JournalConnectorReplyRow as Row } from '../../shared/agent-session/journal/journal-connector-reply'
import {
  connectorReplyConversationKey as key,
  connectorReplyTurnStamps,
  connectorReplyWords,
  isNonLiveSubmission,
  supersededEmptyConversations
} from '../../shared/agent-session/journal/journal-connector-reply-turn'
import { readAgentJournalTurn } from '../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { structuredAgentSessionTurnReply } from '../../shared/agent-session/requests/structured-agent-session-turn-reply'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import type { SqlJournalQueuedMessages } from '../native-chat/agent-session-journal/journal-sql-queued-messages'
import { readJournalTurnOpenerRows } from '../native-chat/agent-session-journal/journal-turn-opener-rows'
import { queuePauseHolding } from '../native-chat/agent-session-journal/queued-messages/queued-message-pause'
import type { ReplyRecoveryChat } from './external-conversation-reply-recovery'
import { opensConversationReport } from './external-conversation-turn-opener'

type Link = Pick<ExternalConversationLink, 'source' | 'externalId' | 'bot' | 'createdAt'>
type Queue = Pick<SqlJournalQueuedMessages, 'list' | 'pauses' | 'mailOwed'>
export type ReplyHandoff = (id: string, row: Row) => Promise<'taken' | 'pending' | undefined>

export function replyHandoff(
  chat: () => Pick<ReplyRecoveryChat, 'journalReads'> | null,
  links: (id: string) => readonly Link[],
  queue: (id: string) => Promise<Queue | undefined>
): ReplyHandoff {
  return async (id, { sessionId, epoch, account, conversation, deliveryId }) => {
    const reads = await chat()?.journalReads(sessionId)
    if (!reads) {
      return
    }
    // Read the queue first so a card handed over during the read appears in at least one view.
    const cards = await queue(sessionId)
    const waiting = (await cards?.list()) ?? []
    const pauses = cards && waiting.length ? await cards.pauses() : []
    const anchors = { itemIds: [id], anchorsOnly: true, withoutToolOutput: true }
    const { snapshot } = await reads.operationWindow(anchors)
    const { items, submissions, cursor } = snapshot
    const byId = new Map(items.map((item) => [item.itemId, item]))
    const original = byId.get(id)
    if (!original || snapshot.sessionId !== sessionId || cursor.epoch !== epoch) {
      return
    }
    const { openerIds } = await readJournalTurnOpenerRows(reads, items)
    const openerOf = (user?: string) => (user ? byId.get(openerIds.get(user) ?? user) : undefined)
    const opener = openerOf(readAgentJournalTurn(original.body)?.userItemId)
    const group = key(account, conversation)
    if (supersededEmptyConversations(snapshot, id, opener?.itemId, openerIds).has(group)) {
      return 'taken'
    }
    const same = (c: Row['conversation']) => key(account, c) === group
    const body = opener?.body.kind === 'message' ? opener.body : undefined
    const source = body?.connectorDelivery ?? body?.connectorClaim?.origin[0]
    const all = connectorReplyTurnStamps(snapshot, opener, id)
    const stamps = all.filter((s) => same(s.conversation))
    const [link, other] = links(sessionId)
    const bound = link && !other && same(link) && link.createdAt <= original.observedAt
    const attributable =
      source?.account === account &&
      same(source.conversation) &&
      stamps.every((s) => s.account === account) &&
      stamps.some((s) => s.deliveryId === deliveryId || s.carried?.includes(deliveryId))
    const report = (body: AgentJournalMessageItem, origin?: string) => {
      const claim = body.connectorClaim
      const target = claim?.reportConversation
      return (
        bound &&
        attributable &&
        body.role === 'user' &&
        !body.connectorDelivery &&
        opensConversationReport(body, link) &&
        (claim
          ? claim.cutTurnId === id && !claim.origin.length && target && same(target)
          : origin === id)
      )
    }
    let pending = waiting.some(
      (card) =>
        card.state === 'waiting' &&
        card.holdReason === null &&
        card.queuedAt?.epoch === epoch &&
        !queuePauseHolding(pauses, card) &&
        report(card.body) &&
        (!card.body.from || (cards?.mailOwed?.(card.body.from) ?? 'owed') === 'owed')
    )
    const sends = new Map(submissions.map((s) => [agentJournalSubmissionKey(s.clientMessageId), s]))
    const opening = new Set<string>()
    for (const item of items) {
      if (item.sequence <= original.sequence || !isRootAgentJournalItem(item)) {
        continue
      }
      const send = sends.get(item.itemId)
      const live = send && !send.answeredInTurn && !isNonLiveSubmission(send)
      if (live && item.body.kind === 'message') {
        const stamp = item.body.connectorDelivery
        if (stamp && key(stamp.account, stamp.conversation) === group) {
          return 'taken'
        }
        if (send.dispatchState === 'pending' && report(item.body)) {
          opening.add(item.itemId)
        }
      }
      const turn = readAgentJournalTurn(item.body)
      const next = openerOf(turn?.userItemId)
      if (
        !turn ||
        !link ||
        next?.body.kind !== 'message' ||
        !report(next.body, turn.originTurnItemId) ||
        sends.get(next.itemId)?.answeredInTurn?.turnItemId === id
      ) {
        continue
      }
      opening.delete(next.itemId)
      if (turn.state === 'running') {
        pending = true
      } else if (turn.state === 'completed' && turn.outcome === 'success') {
        const { botProse, prose } = structuredAgentSessionTurnReply(items, item.itemId)
        if ((link.bot ? connectorReplyWords(botProse, { bot: true }) : prose)?.trim()) {
          return 'taken'
        }
      }
    }
    return pending || opening.size ? 'pending' : undefined
  }
}
