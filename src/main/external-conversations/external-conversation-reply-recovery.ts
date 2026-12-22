import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { ConnectorClaimCut } from '../native-chat/agent-session-wire/recovery/structured-agent-session-connector-claims'
import type { AgentJournalSubmission } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { JournalSqlReads } from '../native-chat/agent-session-journal/journal-sql-reads'
import type {
  AgentJournalConnectorClaim,
  AgentJournalConnectorDelivery
} from '../../shared/agent-session/journal/agent-journal-bot-message-fields'
import type {
  JournalConnectorReplyReader,
  JournalConnectorReplyRow
} from '../../shared/agent-session/journal/journal-connector-reply'
import { recoveryThreadAnsweredDmHomeMatcher } from '../../shared/agent-session/journal/journal-connector-reply-dm-home'
import { readAgentJournalTurn } from '../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import { readAgentSessionFailureFact } from '../../shared/agent-session/failures/agent-session-failure'
import type { ConnectorFailure } from '../../shared/connectors/connector-cloud-contract'
import { connectorFailure } from './external-conversation-failure'
import type { ConnectorReplyCutJournal } from '../connector-cloud/connector-reply-outbox'
import { handoffForPass, type ReplyHandoff } from './external-conversation-reply-handoff'
import type { ConversationReplyFill } from './external-conversation-reply-fill'
import { fillRecoveredTurn } from './external-conversation-reply-turn-fill'
import { heldHeads } from './external-conversation-reply-empty-retry'
import { reportConversationFor } from './external-conversation-report-claim'
import type { ExternalConversationLinkStore } from './external-conversation-links'
import {
  claimCut,
  expectOf,
  keyOf,
  queuedSupersededConversations,
  readReplyEvidence,
  type ReplyRecoveryVerdict,
  rowVerdict,
  turnVerdictOf
} from './external-conversation-reply-evidence'

// Rows a live turn end didn't fill. Boot fills them from the journal, and a
// watch on each such chat settles the rest as its journal moves (withdrawn cards fill in their own
// transaction; it only wakes the sender).

// Chats opened at once by the boot scan.
const OPEN_AT_ONCE = 2
// A watched chat's journal moves with every streamed token; it is settled once it pauses.
const SETTLE_AFTER_MS = 2_000

export type ReplyRecoveryChat = {
  conversation(sessionId: string): Promise<unknown>
  journalReads(
    sessionId: string
  ): Promise<Pick<JournalSqlReads, 'canonicalItemIds' | 'operationWindow'>>
  observeJournalPublications(sessionId: string, observer: () => void): () => void
}

type Unfilled = JournalConnectorReplyRow

export type SlackNotice = (
  id: string,
  turn: string
) => Promise<number | 'moved' | 'superseded' | 'unavailable' | undefined>
export class ConnectorReplyRecovery {
  private readonly notices = new Set<{ id: string; changed: PromiseWithResolvers<void> }>()

  // Listen before reading so a switch settling during the read cannot strand a held notice.
  readonly slackNotice: SlackNotice = async (id, turn) => {
    const limit = getStructuredAgentSessionHost()?.usageLimitContinue
    if (!limit) {
      return 'unavailable'
    }
    const wait = { id, changed: Promise.withResolvers<void>() }
    this.notices.add(wait)
    let ended = false
    try {
      while (this.notices.has(wait)) {
        const notice = await limit.noticeAt(id, turn)
        if (!this.notices.has(wait)) {
          return 'superseded'
        }
        // An ended cut may have moved or been replaced. Only the final read can tell.
        if (ended && notice !== 'moved' && notice !== 'superseded') {
          return 'unavailable'
        }
        if (notice !== 'held') {
          return notice
        }
        await wait.changed.promise
        wait.changed = Promise.withResolvers<void>()
        ended =
          this.notices.has(wait) &&
          (await this.deps.usageLimitDisposition?.(id, turn)) !== 'pending'
      }
      return 'superseded'
    } catch {
      return this.notices.has(wait) ? 'unavailable' : 'superseded'
    } finally {
      this.notices.delete(wait)
    }
  }

  private readonly watches = new Map<string, () => void>()
  private readonly settling = new Map<string, Promise<void>>()
  private readonly again = new Set<string>()
  // Chats owing a usage-limit pause: its end (a cancel, the setting, a closed chat) moves no journal,
  // only the chat's status.
  private readonly paused = new Set<string>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  // Until this start's own continuations of restart cuts settled, a cut may still be claimed.
  private continuationsSettled: boolean
  private readonly startedAt = Date.now()

  constructor(
    private readonly deps: {
      journal: () => (Omit<ConnectorReplyCutJournal, 'read'> & JournalConnectorReplyReader) | null
      chat: () => ReplyRecoveryChat | null
      /** Whether the chat still exists. */
      hasSession: (sessionId: string) => boolean
      /** Whether the chat is a bot's conversation, whose quiet marker means nothing to tell. */
      isBot: (sessionId: string) => boolean
      /** The chat's agent, which names it in the failure a source shows. */
      agentOf: (sessionId: string) => string
      fillTurn: ConversationReplyFill
      handoff?: ReplyHandoff
      /** Rows were filled: wake the sender. */
      filled: () => void
      /** Whether a usage-limit cut's requests still wait for its automatic continue. */
      usageLimitDisposition?: (sessionId: string, turnItemId: string) => Promise<string | undefined>
      restorePause?: (
        sessionId: string,
        turnItemId: string,
        rows: Unfilled[],
        notice: SlackNotice
      ) => void
      /** Settles once this start continued what the last run cut, or left it to a person. */
      continuationsSettled?: Promise<unknown>
      /** Rows held for an empty turn's retry still being sent: its send settles them. */
      retrySending?: (row: JournalConnectorReplyRow) => boolean
    }
  ) {
    this.continuationsSettled = deps.continuationsSettled === undefined
    const settleCuts = () => {
      this.continuationsSettled = true
      this.watches.forEach((_, id) => this.later(id))
    }
    void deps.continuationsSettled?.then(settleCuts, settleCuts)
  }

  /** One pass over every row: filled ones go, unfilled chats are opened two at a time and settled. */
  async boot(): Promise<void> {
    const journal = this.deps.journal()
    const rows = (await journal?.read().catch(() => [])) ?? []
    if (rows.some((row) => row.fill)) {
      this.deps.filled()
    }
    const sessions = [...new Set(rows.filter((row) => !row.fill).map((row) => row.sessionId))]
    const next = async (): Promise<void> => {
      for (let sessionId = sessions.shift(); sessionId; sessionId = sessions.shift()) {
        await this.settle(sessionId, true)
      }
    }
    await Promise.all(Array.from({ length: OPEN_AT_ONCE }, next))
  }

  /** Stops every watch: another host, or connectors off. */
  dispose(): void {
    this.watches.forEach((release) => release())
    this.watches.clear()
    this.timers.forEach((timer) => clearTimeout(timer))
    this.timers.clear()
    this.paused.clear()
    this.notices.forEach((wait) => wait.changed.resolve())
    this.notices.clear()
  }

  /** A request was admitted to this chat: its journal is watched from now on, subscribed before the
   *  first read, so a withdrawal, rejection or turn end while nothing else listens still settles it. */
  admitted(sessionId: string): void {
    const chat = this.deps.chat()
    if (chat) {
      this.watch(chat, sessionId)
      this.later(sessionId)
    }
  }

  /** A chat's turn ended: rows it left unfilled are watched from now on. */
  turnEnded(sessionId: string): void {
    this.later(sessionId)
  }

  private settle(sessionId: string, open = false): Promise<void> {
    const running = this.settling.get(sessionId)
    if (running) {
      this.again.add(sessionId)
      return running
    }
    const pass = (async () => {
      do {
        this.again.delete(sessionId)
        await this.settleOnce(sessionId, open).catch((error: unknown) =>
          console.warn('[connector] could not settle reply outbox rows', error)
        )
      } while (this.again.has(sessionId))
    })().finally(() => this.settling.delete(sessionId))
    this.settling.set(sessionId, pass)
    return pass
  }

  private async settleOnce(sessionId: string, open: boolean): Promise<void> {
    const journal = this.deps.journal()
    const chat = this.deps.chat()
    if (!journal || !chat) {
      return
    }
    const { retrySending, filled } = this.deps
    const handoff = handoffForPass(this.deps.handoff)
    const available = (row: JournalConnectorReplyRow) => !row.fill && !retrySending?.(row)
    const readOpen = async () =>
      (await journal.read(sessionId, { unfilledOnly: true })).filter(available)
    const unfilled = await readOpen()
    if (!unfilled.length) {
      this.unwatch(sessionId)
      return filled()
    }
    if (!this.deps.hasSession(sessionId)) {
      await journal.fillOutcomes(
        unfilled.map((row) => ({
          ...keyOf(row),
          outcome: 'not_found',
          answerDeliveryId: row.deliveryId,
          ...expectOf(row)
        }))
      )
      this.unwatch(sessionId)
      return filled()
    }
    if (open) {
      // Opening runs death settlement, so a turn the quit cut short reads interrupted.
      await chat.conversation(sessionId)
    }
    this.watch(chat, sessionId)
    const rejectionOf = (submission: AgentJournalSubmission) =>
      this.rejectionOf(sessionId, submission)
    const view = await readReplyEvidence(chat, sessionId, unfilled, rejectionOf)
    const { snapshot } = view
    const turns = view.turns()
    // Requests a turn with no verdict yet claims: owed and watched until it has one. Requests
    // a cut turn claims: owed to a continuation until this start's own continuations settled.
    const unresolved: AgentJournalConnectorDelivery[] = []
    const cut: AgentJournalConnectorDelivery[] = []
    const fillTurn: ConversationReplyFill = (turn) => {
      // The second pass must leave any rows this turn deliberately deferred open.
      unresolved.push(...turn.stamps)
      return this.deps.fillTurn(turn, handoff)
    }
    const deps = { ...this.deps, fillTurn }
    for (const turn of turns) {
      const verdict = await fillRecoveredTurn(chat, sessionId, snapshot, turn, deps)
      ;(verdict.kind === 'cut' ? cut : unresolved).push(...verdict.stamps)
    }
    const idle = !turns.some((turn) => readAgentJournalTurn(turn.body)?.state === 'running')
    const lastEnded = Math.max(
      0,
      ...turns.filter((turn) => turnVerdictOf(turn) !== null).map((turn) => turn.sequence)
    )
    const left = await readOpen()
    const endedCuts = new Set<string>()
    const paused = left.flatMap((row) =>
      row.cut?.kind === 'usage_limit' && row.claimMessageId === undefined ? [row.cut.turnId] : []
    )
    for (const turnItemId of new Set(paused)) {
      const disposition = await this.deps.usageLimitDisposition?.(sessionId, turnItemId)
      // Ambiguous with the row unclaimed: the continue was never admitted (a claim commits with it).
      if (disposition === 'ended' || disposition === 'ambiguous') {
        endedCuts.add(turnItemId)
      } else if (open && disposition === 'pending' && idle) {
        this.deps.restorePause?.(sessionId, turnItemId, left, this.slackNotice)
      }
    }
    const facts = {
      view: handoff ? { ...view, isSupersededEmpty: () => false } : view,
      cut,
      unresolved,
      settled: this.continuationsSettled,
      endedCuts,
      idle,
      lastEnded,
      startedAt: this.startedAt,
      queuedConversations: handoff ? undefined : queuedSupersededConversations(left, view),
      rejectionOf
    }
    const answeredDmHome = recoveryThreadAnsweredDmHomeMatcher(left, view)
    const fills: { row: JournalConnectorReplyRow; verdict: ReplyRecoveryVerdict }[] = []
    for (const row of left) {
      const verdict = rowVerdict(row, facts)
      if (!verdict) {
        continue
      }
      if (answeredDmHome(row)) {
        fills.push({ row, verdict: { outcome: 'unattributed' } })
        continue
      }
      if (verdict.outcome === 'no_answer' && row.cut) {
        const state = (await handoff?.(row.cut.turnId, sessionId))?.(row)
        if (state === 'pending') {
          continue
        }
        if (state === 'taken') {
          verdict.outcome = 'unattributed'
        } else if (row.retryToolsRan) {
          verdict.toolsRan = true
        }
      }
      fills.push({ row, verdict })
    }
    const heads = heldHeads(
      fills.flatMap(({ row, verdict }) =>
        verdict.outcome === 'no_answer' || verdict.prose ? [row] : []
      ),
      snapshot.items
    )
    await journal.fillOutcomes(
      fills.map(({ row, verdict }) => ({
        ...keyOf(row),
        ...verdict,
        answerDeliveryId: heads.get(row) ?? row.deliveryId,
        ...expectOf(row)
      }))
    )
    const owed = (await journal.read(sessionId, { unfilledOnly: true })).filter((row) => !row.fill)
    if (owed.some((row) => row.cut?.kind === 'usage_limit' && !row.claimMessageId)) {
      this.paused.add(sessionId)
    } else {
      this.paused.delete(sessionId)
    }
    if (!owed.length) {
      this.unwatch(sessionId)
    }
    filled()
  }

  /** A continuation about to be sent for a cut of this chat: claimCut. */
  async claimFor(
    sessionId: string,
    cut: ConnectorClaimCut,
    store?: ExternalConversationLinkStore
  ): Promise<AgentJournalConnectorClaim | undefined> {
    const journal = this.deps.journal()
    const chat = this.deps.chat()
    return journal && chat
      ? await claimCut(
          journal,
          chat,
          sessionId,
          cut,
          (submission) => this.rejectionOf(sessionId, submission),
          store ? (id) => reportConversationFor(store, id) : undefined
        )
      : undefined
  }

  /** A typed rejection says why, as the live end would. */
  private rejectionOf(
    sessionId: string,
    submission: AgentJournalSubmission
  ): { failure?: ConnectorFailure } {
    const fact = readAgentSessionFailureFact(submission.rejection)
    const failure = fact && connectorFailure(fact, this.deps.agentOf(sessionId), sessionId)
    return failure ? { failure } : {}
  }

  private watch(chat: ReplyRecoveryChat, sessionId: string): void {
    if (!this.watches.has(sessionId)) {
      this.watches.set(
        sessionId,
        chat.observeJournalPublications(sessionId, () => this.later(sessionId))
      )
    }
  }

  /** A chat's status was published, or its continue's scheduler says it may have ended (none
   *  named: every chat): a pause it owes may have ended. */
  statusChanged(sessionId?: string): void {
    for (const wait of this.notices) {
      if (sessionId === undefined || wait.id === sessionId) {
        wait.changed.resolve()
      }
    }
    for (const id of sessionId === undefined ? [...this.paused] : [sessionId]) {
      if (this.paused.has(id)) {
        this.later(id)
      }
    }
  }

  private later(sessionId: string): void {
    clearTimeout(this.timers.get(sessionId))
    const timer = setTimeout(() => {
      this.timers.delete(sessionId)
      void this.settle(sessionId)
    }, SETTLE_AFTER_MS)
    timer.unref?.()
    this.timers.set(sessionId, timer)
  }

  private unwatch(sessionId: string): void {
    this.watches.get(sessionId)?.()
    this.watches.delete(sessionId)
  }
}
