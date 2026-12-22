import { agentJournalSubmissionKey } from '#shared/agent-session/journal/agent-session-journal-item-key'
import { isRootAgentJournalItem } from '#shared/agent-session/journal/agent-session-journal-producer'
import { orchestrationMailNotice } from '#shared/agent-session/journal/agent-session-message-source'
import type {
  AgentJournalMessageItem,
  AgentJournalSubmission
} from '#shared/agent-session/journal/agent-session-journal-types'
import type { JournalConnectorReplyRow as Row } from '#shared/agent-session/journal/journal-connector-reply'
import {
  connectorReplyConversationKey as key,
  connectorReplyTurnStamps,
  connectorReplyWords,
  isNonLiveSubmission,
  isLaterSubmission,
  supersededEmptyConversations
} from '#shared/agent-session/journal/journal-connector-reply-turn'
import { readAgentJournalTurn } from '#shared/agent-session/lifecycle/records/agent-session-turn-record'
import { structuredAgentSessionTurnReply } from '#shared/agent-session/requests/structured-agent-session-turn-reply'
import type { ExternalConversationLink } from '#shared/connectors/external-conversation-link'
import type { SqlJournalQueuedMessages } from '../native-chat/agent-session-journal/store/journal-sql-queued-messages'
import { readJournalTurnOpenerRows } from '../native-chat/agent-session-journal/items/journal-turn-opener-rows'
import { queuePauseHolding } from '../native-chat/agent-session-journal/queued-messages/queued-message-pause'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { readMessageSenderDispatch } from '../runtime/orchestration/db/messages/message-sender-dispatch'
import { exposeUtcTimestamp } from '../runtime/orchestration/db/utc-timestamp'
import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import type { ReplyRecoveryChat } from './external-conversation-reply-recovery'
import { opensConversationReport } from './external-conversation-turn-opener'

type Link = Pick<ExternalConversationLink, 'source' | 'externalId' | 'bot' | 'createdAt'>
type Queue = Pick<SqlJournalQueuedMessages, 'pauses'> & {
  mailOwed?: (from: unknown) => 'owed' | 'taken' | 'gone' | undefined
}
type Check = (row: Row) => 'taken' | 'pending' | undefined
export type ReplyHandoff = (id: string, sessionId: string) => Promise<Check>

export function handoffForPass(read?: ReplyHandoff): ReplyHandoff | undefined {
  if (!read) {
    return
  }
  const cuts = new Map<string, Promise<Check>>()
  return (id, sessionId) => {
    const check = cuts.get(id) ?? read(id, sessionId)
    cuts.set(id, check)
    return check
  }
}

// A worker's message points to the immutable sender dispatch, not a background notification origin.
function dispatchedDuring(
  db: OrchestrationDb,
  body: AgentJournalMessageItem,
  sessionId: string,
  belongs: (at: number) => boolean
): boolean {
  const notice = orchestrationMailNotice(body.from)
  if (!notice?.messages.length || !body.from?.senders.every((s) => s.relation === 'worker')) {
    return false
  }
  const creator = createChatOrcaSessionIdResolver()(sessionId)
  return notice.messages.every(({ messageId, runId }) => {
    const sender = readMessageSenderDispatch(db, messageId)
    const dispatch = sender && db.dispatches.getDispatchContextById(sender.dispatchId)
    if (
      !dispatch?.dispatched_at ||
      dispatch.creator_orca_session_id !== creator ||
      dispatch.creator_turn_source !== 'connector' ||
      dispatch.run_id !== runId ||
      notice.mailbox !== `run:${runId}`
    ) {
      return false
    }
    return belongs(Date.parse(exposeUtcTimestamp(dispatch.dispatched_at) ?? ''))
  })
}

export function replyHandoff(
  chat: () => Pick<ReplyRecoveryChat, 'journalReads'> | null,
  links: (id: string) => readonly Link[],
  queue: (id: string) => Promise<Queue | undefined>,
  orchestration: () => OrchestrationDb
): ReplyHandoff {
  return async (id, sessionId) => {
    const reads = await chat()?.journalReads(sessionId)
    if (!reads) {
      return () => undefined
    }
    const {
      snapshot,
      waitingCards = [],
      recoveredThrough
    } = await reads.operationWindow({
      itemIds: [id],
      placedOnly: true,
      includeWaitingCards: true,
      withoutToolOutput: true
    })
    const { items, submissions, cursor } = snapshot
    const byId = new Map(items.map((item) => [item.itemId, item]))
    const original = byId.get(id)
    const record = readAgentJournalTurn(original?.body)
    if (!original || !record || snapshot.sessionId !== sessionId) {
      return () => undefined
    }
    const { openerIds } = await readJournalTurnOpenerRows(reads, items)
    const openerOf = (user?: string) => (user ? byId.get(openerIds.get(user) ?? user) : undefined)
    const opener = openerOf(record.userItemId)
    const body = opener?.body.kind === 'message' ? opener.body : undefined
    const source = body?.connectorDelivery ?? body?.connectorClaim?.origin[0]
    const stamps = connectorReplyTurnStamps(snapshot, opener, id)
    const sends = new Map(submissions.map((s) => [agentJournalSubmissionKey(s.clientMessageId), s]))
    const latest = new Map<string, AgentJournalSubmission>()
    for (const send of submissions) {
      const card = send.queuedMessageId ?? send.clientMessageId
      const previous = latest.get(card)
      if (!previous || isLaterSubmission(send, previous)) {
        latest.set(card, send)
      }
    }
    const eligible = items.filter((item) => {
      const send = sends.get(item.itemId)
      return (
        !send ||
        (!isNonLiveSubmission(send) &&
          latest.get(send.queuedMessageId ?? send.clientMessageId) === send &&
          send.answeredInTurn?.via !== 'steer' &&
          send.answeredInTurn?.turnItemId !== id)
      )
    })
    const taken = supersededEmptyConversations(
      { items: eligible, submissions },
      id,
      opener?.itemId,
      openerIds
    )
    const cards = waitingCards.length ? await queue(sessionId) : undefined
    const pauses = (await cards?.pauses()) ?? []
    const [link, other] = links(sessionId)
    const bound =
      link &&
      !other &&
      source &&
      link.createdAt <= (record.startedAt ?? original.observedAt) &&
      key(source.account, link) === key(source.account, source.conversation) &&
      !stamps.some(
        (s) =>
          s.account !== source.account &&
          key(source.account, s.conversation) === key(source.account, link)
      )
    const started = record.startedAt ?? opener?.observedAt ?? original.observedAt
    const ended = record.completedAt ?? original.observedAt
    // Dispatches have second precision. A second shared by two possible creators is ambiguous.
    const belongs = (at: number) => {
      if (!(at + 1000 > started && at <= ended)) {
        return false
      }
      return !items.some((item) => {
        const turn = readAgentJournalTurn(item.body)
        if (!turn || item === original || !isRootAgentJournalItem(item)) {
          return false
        }
        const input = openerOf(turn.userItemId)?.body
        return (
          input?.kind === 'message' &&
          !!input.connectorDelivery &&
          (turn.startedAt ?? item.observedAt) < at + 1000 &&
          (turn.completedAt ?? item.observedAt) >= at
        )
      })
    }
    const reportCuts = new Set<string>()
    const report = (message: AgentJournalMessageItem, origin?: string) => {
      if (
        !bound ||
        !link ||
        message.role !== 'user' ||
        message.connectorDelivery ||
        !opensConversationReport(message, link)
      ) {
        return false
      }
      const claim = message.connectorClaim
      if (claim) {
        return !claim.origin.length && !!claim.reportConversation && reportCuts.has(claim.cutTurnId)
      }
      if (origin) {
        return origin === id
      }
      return !!message.from && dispatchedDuring(orchestration(), message, sessionId, belongs)
    }
    let pending = false
    let answered = false
    // Without an opening boundary, only a newer accepted prompt's completed root turn proves progress.
    let settledThrough = recoveredThrough?.epoch === cursor.epoch ? recoveredThrough.sequence : 0
    const opened = new Set<string>()
    const valid = new Set(eligible)
    for (const item of eligible) {
      if (item.sequence <= original.sequence || !isRootAgentJournalItem(item)) {
        continue
      }
      const turn = readAgentJournalTurn(item.body)
      const next = openerOf(turn?.userItemId)
      if (!turn || !next || !valid.has(next) || next.body.kind !== 'message') {
        continue
      }
      opened.add(next.itemId)
      if (
        recoveredThrough === undefined &&
        turn.state === 'completed' &&
        next.body.role === 'user' &&
        sends.get(next.itemId)?.dispatchState === 'accepted'
      ) {
        settledThrough = Math.max(settledThrough, next.sequence)
      }
      if (!link || !report(next.body, turn.originTurnItemId)) {
        continue
      }
      if (turn.state === 'interrupted' || turn.outcome === 'failure') {
        reportCuts.add(item.itemId)
        reportCuts.add(turn.turnId)
      }
      if (turn.state === 'running') {
        pending = true
      } else if (turn.state === 'completed' && turn.outcome === 'success') {
        const { botProse, prose } = structuredAgentSessionTurnReply(items, item.itemId)
        if ((link.bot ? connectorReplyWords(botProse, { bot: true }) : prose)?.trim()) {
          answered = true
        }
      }
    }
    const waiting = (message: AgentJournalMessageItem, acceptedSequence?: number) => {
      const stamp = message.connectorDelivery
      if (stamp) {
        if (!stamps.some((s) => s.account === stamp.account && s.deliveryId === stamp.deliveryId)) {
          taken.add(key(stamp.account, stamp.conversation))
        }
      } else if (
        (acceptedSequence === undefined || acceptedSequence > settledThrough) &&
        report(message)
      ) {
        pending = true
      }
    }
    for (const { card } of waitingCards) {
      if (
        card.state === 'waiting' &&
        card.holdReason === null &&
        card.queuedAt?.epoch === cursor.epoch &&
        !latest.has(card.messageId) &&
        !queuePauseHolding(pauses, card) &&
        (!card.body.from || (cards?.mailOwed?.(card.body.from) ?? 'owed') === 'owed')
      ) {
        waiting(card.body)
      }
    }
    for (const item of eligible) {
      const send = sends.get(item.itemId)
      if (
        send &&
        !opened.has(item.itemId) &&
        item.itemId !== opener?.itemId &&
        isRootAgentJournalItem(item) &&
        item.body.kind === 'message' &&
        (item.sequence > original.sequence ||
          (item.sequence > (opener?.sequence ?? original.sequence) && item.body.from)) &&
        (send.dispatchState === 'pending' || send.dispatchState === 'accepted')
      ) {
        waiting(item.body, send.dispatchState === 'accepted' ? item.sequence : undefined)
      }
    }
    return (row) => {
      if (row.epoch !== cursor.epoch || row.sessionId !== sessionId) {
        return
      }
      const group = key(row.account, row.conversation)
      if (taken.has(group)) {
        return 'taken'
      }
      if (
        link &&
        source?.account === row.account &&
        group === key(row.account, link) &&
        stamps.some(
          (s) =>
            s.account === row.account &&
            (s.deliveryId === row.deliveryId || s.carried?.includes(row.deliveryId))
        )
      ) {
        return answered ? 'taken' : pending ? 'pending' : undefined
      }
      return undefined
    }
  }
}
