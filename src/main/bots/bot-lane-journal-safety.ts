import {
  hasJournalDomainDatabaseFile,
  hostJournalStateDirectory,
  readJournalDatabaseViaWorker
} from '../native-chat/agent-session-journal/journal-sql-automation-reads'
import type { LaneJournalSafetySnapshot } from '../native-chat/agent-session-journal/journal-domain-automation-rollover'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'

export { hasJournalDomainDatabaseFile, hostJournalStateDirectory, type LaneJournalSafetySnapshot }

export const MANUAL_OWNER_MESSAGE_PROTECT_WINDOW_MS = 24 * 60 * 60 * 1000

export type LaneJournalSafetyReadResult =
  | { ok: true; snapshot: LaneJournalSafetySnapshot }
  | { ok: false }

export type LaneJournalSyncWitness = {
  readonly validAtCapture: boolean
  verifyStillUnchanged: () => boolean
  dispose: () => void
}

type SyncCounterSnapshot = {
  sessionActive: boolean
  admittedSendCount: number | null
  currentFence: number | null
}

function readSyncCounters(
  host: NonNullable<ReturnType<typeof getStructuredAgentSessionHost>>,
  sessionId: string
): SyncCounterSnapshot {
  const db = host.deps?.journalDatabase
  const store = host.deps?.store
  return {
    sessionActive: Boolean(
      db?.isSessionActive?.(sessionId) || db?.sending?.urgency(sessionId, null).urgent
    ),
    admittedSendCount: store?.admittedSendCount?.(sessionId) ?? null,
    currentFence: store?.getConversation?.(sessionId)?.currentFence ?? null
  }
}

export function captureLaneJournalSyncWitness(
  host: ReturnType<typeof getStructuredAgentSessionHost>,
  sessionId: string
): LaneJournalSyncWitness {
  if (!host) {
    return {
      validAtCapture: true,
      verifyStillUnchanged: () => getStructuredAgentSessionHost() === null,
      dispose: () => undefined
    }
  }
  const initial = readSyncCounters(host, sessionId)
  if (initial.sessionActive) {
    return {
      validAtCapture: false,
      verifyStillUnchanged: () => false,
      dispose: () => undefined
    }
  }
  let publicationObserved = false
  const unsubscribe =
    'observeJournalPublications' in host && typeof host.observeJournalPublications === 'function'
      ? host.observeJournalPublications(sessionId, () => {
          publicationObserved = true
        })
      : null
  return {
    validAtCapture: true,
    verifyStillUnchanged: () => {
      if (publicationObserved) {
        return false
      }
      const liveHost = getStructuredAgentSessionHost()
      if (liveHost !== host) {
        return false
      }
      const live = readSyncCounters(liveHost, sessionId)
      return (
        !live.sessionActive &&
        live.admittedSendCount === initial.admittedSendCount &&
        live.currentFence === initial.currentFence
      )
    },
    dispose: () => {
      unsubscribe?.()
    }
  }
}

export async function tryReadLaneJournalSafety(
  stateDirectory: string | null | undefined,
  sessionId: string,
  cutoffMs?: number
): Promise<LaneJournalSafetyReadResult> {
  try {
    const result = await readJournalDatabaseViaWorker(stateDirectory, {
      kind: 'lane-journal-safety',
      sessionId,
      ...(cutoffMs !== undefined ? { cutoffMs } : {})
    })
    if (!result || result.kind !== 'lane-journal-safety') {
      return { ok: false }
    }
    return { ok: true, snapshot: result.snapshot }
  } catch {
    return { ok: false }
  }
}
