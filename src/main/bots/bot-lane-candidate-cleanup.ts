import { isOrcaSessionId } from '#shared/agent-session/identity/orca-session-address'
import type { Bot } from '#shared/bot-types'
import { readJournalDatabaseViaWorker } from '../native-chat/agent-session-journal/journal-sql-automation-reads'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { closeReplacedBotChat } from './chats/bot-chat-replacement'
import {
  captureLaneJournalSyncWitness,
  hasActiveLaneOrchestrationDebtSync,
  hasJournalDomainDatabaseFile,
  hostChatIsIdle,
  hostJournalStateDirectory,
  tryReadLaneJournalSafety
} from './bot-lane-idle-guard'

const CANDIDATE_ACTIVE_ITEM_STATUSES = ['needs_you', 'working'] as const

function recordCandidateCleanupDeferred(
  candidateId: string,
  context: string,
  reason: string
): void {
  const host = getStructuredAgentSessionHost()
  if (host?.deps?.logger?.warn) {
    host.deps.logger.warn('deferred closing a bot lane candidate session', {
      scope: 'bot-lane-candidate-cleanup',
      sessionId: candidateId,
      context,
      reason
    })
  } else {
    console.warn(`[bots] deferred closing lane candidate ${candidateId} (${context}): ${reason}`)
  }
  if (host && 'releaseIdleSession' in host && typeof host.releaseIdleSession === 'function') {
    void Promise.resolve(host.releaseIdleSession(candidateId)).catch(() => undefined)
  }
}

/** Closes a candidate replacement session `candidateId` strictly through its own serialized
 *  `admitClose` boundary after verifying it has no active turn, pending prompt, queued message,
 *  active item, or unread orchestration debt. If unsafe or refused, keeps it serviceable and schedules recovery. */
export async function closeGuardedBotLaneCandidate(
  runtime: OrcaRuntimeService,
  bot: Pick<Bot, 'id'>,
  candidateId: string,
  closeChat: typeof closeReplacedBotChat,
  options?: {
    stateDirectory?: string | null
    context?: string
  }
): Promise<{ stopped: boolean; reason?: string }> {
  const context = options?.context ?? 'lane-candidate-cleanup'
  const host = getStructuredAgentSessionHost()
  if (!hostChatIsIdle(host, candidateId)) {
    recordCandidateCleanupDeferred(candidateId, context, 'candidate_not_idle')
    return { stopped: false, reason: 'candidate_not_idle' }
  }
  if (typeof host.currentWork === 'function') {
    try {
      const work = await host.currentWork(candidateId)
      if (work?.working() || work?.hasActionablePrompt()) {
        recordCandidateCleanupDeferred(candidateId, context, 'candidate_working')
        return { stopped: false, reason: 'candidate_working' }
      }
    } catch {
      recordCandidateCleanupDeferred(candidateId, context, 'candidate_work_unknown')
      return { stopped: false, reason: 'candidate_work_unknown' }
    }
  }
  const witness = captureLaneJournalSyncWitness(host, candidateId)
  if (!witness.validAtCapture) {
    witness.dispose()
    recordCandidateCleanupDeferred(candidateId, context, 'candidate_journal_active')
    return { stopped: false, reason: 'candidate_journal_active' }
  }
  try {
    const stateDir =
      options?.stateDirectory !== undefined
        ? options.stateDirectory
        : hostJournalStateDirectory(host)
    if (await hasJournalDomainDatabaseFile(stateDir)) {
      const epochRead = await readJournalDatabaseViaWorker(stateDir, {
        kind: 'epoch',
        sessionId: candidateId
      }).catch(() => null)
      if (!epochRead || epochRead.kind !== 'epoch') {
        recordCandidateCleanupDeferred(candidateId, context, 'candidate_journal_unverified')
        return { stopped: false, reason: 'candidate_journal_unverified' }
      }
      if (epochRead.epoch !== null) {
        const journal = await tryReadLaneJournalSafety(stateDir, candidateId)
        if (
          !journal.ok ||
          journal.snapshot.hasPendingPrompt ||
          journal.snapshot.hasQueuedMessages
        ) {
          recordCandidateCleanupDeferred(candidateId, context, 'candidate_journal_debt')
          return { stopped: false, reason: 'candidate_journal_debt' }
        }
      }
    }
    const rootOf = (id: string) => runtime.parts.bots.botItems?.chatRootOf?.(id) ?? id
    const roots = new Set([candidateId, rootOf(candidateId)])
    const orcaIds = [...roots].filter(isOrcaSessionId)
    const initialItemWritesRev = runtime.parts.bots.botItems?.itemWrites?.value
    const itemStore =
      runtime.parts.bots.botItems?.openedStore?.() ?? runtime.parts.bots.botItems?.store?.()
    if (!itemStore || initialItemWritesRev === undefined) {
      recordCandidateCleanupDeferred(candidateId, context, 'candidate_items_unknown')
      return { stopped: false, reason: 'candidate_items_unknown' }
    }
    const activeItems = await itemStore.list({
      botId: bot.id,
      chatIds: [...roots],
      statuses: CANDIDATE_ACTIVE_ITEM_STATUSES,
      limit: 1
    })
    if (activeItems.items.length > 0) {
      recordCandidateCleanupDeferred(candidateId, context, 'candidate_active_item')
      return { stopped: false, reason: 'candidate_active_item' }
    }
    const orchDb = runtime.parts.orchestration.getOrchestrationDb?.()
    if (!orchDb || hasActiveLaneOrchestrationDebtSync(orchDb, roots, orcaIds, rootOf)) {
      recordCandidateCleanupDeferred(candidateId, context, 'candidate_orchestration_debt')
      return { stopped: false, reason: 'candidate_orchestration_debt' }
    }
    if (!witness.verifyStillUnchanged()) {
      recordCandidateCleanupDeferred(candidateId, context, 'candidate_journal_mutated')
      return { stopped: false, reason: 'candidate_journal_mutated' }
    }
    const revision = orchDb.laneWorkRevision
    const verifyCandidateSync = (): boolean =>
      runtime.parts.bots.botItems.itemWrites.value === initialItemWritesRev &&
      orchDb.laneWorkRevision === revision &&
      hostChatIsIdle(getStructuredAgentSessionHost(), candidateId) &&
      witness.verifyStillUnchanged()
    const closed = await closeChat(
      runtime,
      candidateId,
      undefined,
      (work) => work.sessionId === candidateId && work.state === 'idle' && verifyCandidateSync()
    )
    if (!closed.stopped) {
      recordCandidateCleanupDeferred(candidateId, context, closed.reason ?? 'close_refused')
    }
    return closed
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    recordCandidateCleanupDeferred(candidateId, context, reason)
    return { stopped: false, reason }
  } finally {
    witness.dispose()
  }
}
