import type { LarkPlaceNameResolver } from './external-conversation-place'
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
import { replyHandoff } from './external-conversation-reply-handoff'
import { wakeReplyDrainers } from './connector-replies-filled'
import { LocalTurnReplyQueue } from './local-turn-reply-queue'
import { localTurnReplyAccount } from './local-connector-replies'
import { setConnectorClaimSource } from '../native-chat/agent-session-wire/recovery/structured-agent-session-connector-claims'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'

/** The reply outbox's fill, boot recovery and watch (design item 125), for one enabled seam. */
export function connectorReplyOutbox(
  store: ExternalConversationLinkStore,
  runtime: {
    getOrchestrationDb: () => OrchestrationDb
    getLocalChannelRegistry?: () => LocalChannelRegistry
    getConnectorCloud?: () => { repliesFilled(): void } | null
    telegramHost?: { repliesFilled(): void } | null
    larkHost?: { repliesFilled(): void; placeNames?: { resolve: LarkPlaceNameResolver } } | null
    structuredAgentSessionLaunchContinuation?: { continued: Promise<unknown> }
  },
  signal: AbortSignal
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
  const { retry, settleWith } = liveEmptyTurnRetry(journal, getStructuredAgentSessionHost, signal)
  const handoff = replyHandoff(
    getStructuredAgentSessionHost,
    (id) => findLinksForSession(store, id).map(({ link }) => link),
    async (id) => (await getStructuredAgentSessionHost()?.conversation(id))?.journal.queuedMessages,
    () => runtime.getOrchestrationDb()
  )
  const fill = conversationReplyFill(
    journal,
    filled,
    usageLimitReplyPause(journal, usageLimitDisposition, async (sessionId) => {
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
    retrySending: retry.sending,
    // This start's own continuations of restart cuts claim first; whatever they left closes then.
    ...(runtime.structuredAgentSessionLaunchContinuation
      ? { continuationsSettled: runtime.structuredAgentSessionLaunchContinuation.continued }
      : {})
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
