import {
  getStructuredAgentSessionHost,
  onStructuredAgentSessionHostChanged
} from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { LocalChannelRegistry } from './local-channel-registry'
import {
  findLinkForSession,
  findLinksForSession,
  type ExternalConversationLinkStore
} from './external-conversation-links'
import { savedSlackLeave } from './connector-acknowledgement'
import { conversationReplyFill, journalAskedByOwner } from './external-conversation-reply-fill'
import { usageLimitReplyPause } from './external-conversation-reply-pause'
import { liveEmptyTurnRetry } from './external-conversation-reply-empty-retry'
import { ConnectorReplyRecovery } from './external-conversation-reply-recovery'
import { restoreSlackPause } from './external-conversation-restart-cuts'
import { replyHandoff } from './external-conversation-reply-handoff'
import { wakeReplyDrainers, type ReplyDrainers } from './connector-replies-filled'
import { LocalTurnReplyQueue } from './local-turn-reply-queue'
import { localTurnReplyAccount } from './local-connector-replies'
import { setConnectorClaimSource } from '../native-chat/agent-session-wire/recovery/structured-agent-session-connector-claims'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'

/** The reply outbox's fill, boot recovery and watch (design item 125), for one enabled seam. */
export function connectorReplyOutbox(
  store: ExternalConversationLinkStore,
  runtime: {
    getLocalChannelRegistry?: () => LocalChannelRegistry
    parts: {
      orchestration: { getOrchestrationDb: () => OrchestrationDb }
      bots: ReplyDrainers['parts']['bots']
      chats: { structuredAgentSessionLaunchContinuation: { continued: Promise<unknown> } }
    }
  },
  signal: AbortSignal,
  tell: Parameters<typeof restoreSlackPause>[1]
) {
  const journal = () => getStructuredAgentSessionHost()?.deps.store.connectorReplies() ?? null
  const filled = () => wakeReplyDrainers(runtime)
  const localTurnReplies = new LocalTurnReplyQueue({
    journal,
    onSaved: filled,
    replyAccount: (key) => localTurnReplyAccount(key, runtime.getLocalChannelRegistry?.() ?? null)
  })
  const usageLimitDisposition = async (sessionId: string, turnItemId: string) =>
    getStructuredAgentSessionHost()?.usageLimitContinue.disposition(sessionId, turnItemId)
  const pendingReplyTurn = async (id: string, turn: string) =>
    getStructuredAgentSessionHost()?.usageLimitContinue.pendingReplyTurn(id, turn)
  const { retry, settleWith } = liveEmptyTurnRetry(journal, getStructuredAgentSessionHost, signal)
  const handoff = replyHandoff(
    getStructuredAgentSessionHost,
    (id) => findLinksForSession(store, id).map(({ link }) => link),
    async (id) => (await getStructuredAgentSessionHost()?.conversation(id))?.journal.queuedMessages,
    () => runtime.parts.orchestration.getOrchestrationDb()
  )
  const fill = conversationReplyFill(
    journal,
    filled,
    usageLimitReplyPause(journal, pendingReplyTurn, async (sessionId) => {
      const shown = await getStructuredAgentSessionHost()?.readUsageLimitContinue(sessionId)
      return shown?.state === 'scheduled' ? (shown.continueAt ?? shown.resetsAt) : undefined
    }),
    journalAskedByOwner(async (id) => getStructuredAgentSessionHost()?.journalReads(id)),
    retry,
    handoff,
    ({ externalId }, turn) => savedSlackLeave(store, externalId, turn)
  )
  const recovery = new ConnectorReplyRecovery({
    journal,
    chat: getStructuredAgentSessionHost,
    hasSession: (id) => getStructuredAgentSessionHost()?.deps.store.getConversation(id) != null,
    isBot: (id) => findLinksForSession(store, id).some(({ link }) => Boolean(link.bot)),
    agentOf: (sessionId) =>
      getStructuredAgentSessionHost()?.deps.store.getConversation(sessionId)?.provider ??
      findLinkForSession(store, sessionId)?.link.agent ??
      '',
    fillTurn: fill,
    handoff,
    filled,
    usageLimitDisposition,
    restorePause: restoreSlackPause(store, tell, signal),
    retrySending: retry.sending,
    // This start's own continuations of restart cuts claim first; whatever they left closes then.
    continuationsSettled: runtime.parts.chats.structuredAgentSessionLaunchContinuation.continued
  })
  settleWith(recovery)
  setConnectorClaimSource((sessionId, cut) => recovery.claimFor(sessionId, cut, store))
  let unwatchStatus: (() => void) | undefined
  let unwatchPauses: (() => void) | undefined
  const boot = () => {
    recovery.dispose()
    unwatchStatus?.()
    unwatchPauses?.()
    const host = getStructuredAgentSessionHost()
    // A setting change or a never-loaded chat's close publishes no status: its scheduler says so.
    unwatchPauses = host?.usageLimitContinue.onDispositionChange((id) => recovery.statusChanged(id))
    // Every end of a usage-limit pause publishes the chat's status (its continue's state).
    unwatchStatus = host?.subscribeStatus({
      id: 'connector-reply-pauses',
      emit: (e) => {
        const list = e.type === 'status' ? [e.session] : e.type === 'snapshot' ? e.sessions : []
        list.forEach((s) => recovery.statusChanged(s.sessionId))
      }
    })
    if (host) {
      void recovery.boot()
      void localTurnReplies.flush()
    }
  }
  const stop = onStructuredAgentSessionHostChanged(boot)
  signal.addEventListener('abort', () => {
    ;[stop, unwatchStatus, unwatchPauses].forEach((fn) => fn?.())
    setConnectorClaimSource(null)
    recovery.dispose()
    localTurnReplies.dispose()
  })
  boot()
  return {
    slackNotice: recovery.slackNotice,
    fill: async (turn: Parameters<typeof fill>[0]) => {
      const filledTurn = await fill(turn)
      recovery.turnEnded(turn.sessionId)
      return filledTurn
    },
    admitted: (sessionId: string) => recovery.admitted(sessionId),
    enqueueLocalTurnReply: (
      event: Parameters<LocalTurnReplyQueue['enqueue']>[0],
      mode?: 'watched' | 'unwatched'
    ) =>
      mode === 'watched' ? localTurnReplies.persistWatched(event) : localTurnReplies.enqueue(event),
    flushLocalTurnReplies: () => void localTurnReplies.flush()
  }
}
