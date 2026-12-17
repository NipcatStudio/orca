import {
  formatOrcaSessionAddress,
  isOrcaSessionId,
  type OrcaSessionId
} from '../../shared/agent-session/identity/orca-session-address'
import type { Bot } from '../../shared/bot-types'
import { botHome } from '../../shared/bots/bot-home-of'
import type { BotLane, BotLaneStore } from '../../shared/bots/bot-lanes'
import { chatIsIdle } from '../external-conversations/external-conversation-chat'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { BotDispatchPlacement } from './bot-chat-dispatches'
import {
  captureLaneJournalSyncWitness,
  hasJournalDomainDatabaseFile,
  hostJournalStateDirectory,
  MANUAL_OWNER_MESSAGE_PROTECT_WINDOW_MS,
  tryReadLaneJournalSafety
} from './bot-lane-journal-safety'
import { readSideChatRuns } from './bot-side-chat-active-runs'

export {
  captureLaneJournalSyncWitness,
  hasJournalDomainDatabaseFile,
  hostJournalStateDirectory,
  MANUAL_OWNER_MESSAGE_PROTECT_WINDOW_MS,
  tryReadLaneJournalSafety,
  type LaneJournalSafetyReadResult,
  type LaneJournalSafetySnapshot,
  type LaneJournalSyncWitness
} from './bot-lane-journal-safety'

const DIRECT_CHAT_DEBT_SQL = `SELECT 1 WHERE
  EXISTS (SELECT 1 FROM messages WHERE to_handle = ?1 AND read = 0)
  OR EXISTS (SELECT 1 FROM open_bot_requests WHERE from_handle = ?1)`
const ACTIVE_ITEM_STATUSES = ['needs_you', 'working'] as const

export type BotLaneReplaceDeferredReason =
  | 'lane_session_busy'
  | 'lane_version_conflict'
  | 'lane_reset_aborted'

export class BotLaneReplaceDeferredError extends Error {
  readonly code: BotLaneReplaceDeferredReason
  constructor(code: BotLaneReplaceDeferredReason) {
    super(code)
    this.name = 'BotLaneReplaceDeferredError'
    this.code = code
  }
}

export const isBotLaneReplaceDeferredError = (e: unknown): e is BotLaneReplaceDeferredError =>
  e instanceof BotLaneReplaceDeferredError

export type LaneSafetyFence = {
  prepareClose: (nextId: string) => boolean
  verifySync: () => boolean
  dispose: () => void
}

export type LaneSafeReplaceOptions = {
  requireJournal?: boolean
  stateDirectory?: string | null
  protectManualWindowNow?: number | null
}

export function hostChatIsIdle(
  host: ReturnType<typeof getStructuredAgentSessionHost>,
  sessionId: string
): host is NonNullable<ReturnType<typeof getStructuredAgentSessionHost>> {
  if (!host) {
    return false
  }
  if (
    host.reads?.agentStarting?.(sessionId) === true ||
    host.reads?.startWindingDown?.(sessionId) === true
  ) {
    return false
  }
  return typeof host.publishedWork === 'function' ? chatIsIdle(host, sessionId) : true
}

export const isBotLaneSessionCurrentlyIdle = (sessionId: string): boolean =>
  hostChatIsIdle(getStructuredAgentSessionHost(), sessionId)

export function hasActiveLaneOrchestrationDebtSync(
  orchDb: OrchestrationDb,
  roots: ReadonlySet<string>,
  orcaIds: readonly OrcaSessionId[],
  rootOf: (id: string) => string
): boolean {
  const coordIds = new Set<OrcaSessionId>(orcaIds)
  const boundRows = orchDb.db
    .prepare(
      'SELECT DISTINCT coordinator_orca_session_id AS id FROM runs WHERE coordinator_orca_session_id IS NOT NULL'
    )
    .all()
  for (const row of boundRows) {
    const id = typeof row.id === 'string' ? row.id : null
    if (id && isOrcaSessionId(id) && roots.has(rootOf(id))) {
      coordIds.add(id)
    }
  }
  if (coordIds.size > 0) {
    const checkIds = [...coordIds]
    if (readSideChatRuns(orchDb, checkIds, false).runIds.length > 0) {
      return true
    }
    const directStmt = orchDb.db.prepare(DIRECT_CHAT_DEBT_SQL)
    if (checkIds.some((id) => directStmt.get(formatOrcaSessionAddress(id)) !== undefined)) {
      return true
    }
  }
  return new BotDispatchPlacement(
    (id) => (roots.has(rootOf(id)) ? rootOf(id) : null),
    () => null,
    { orcaSessionIds: [...roots], paneKeys: [] }
  )
    .walk(orchDb)
    .dispatches()
    .some((worker) => !worker.settled)
}

export async function prepareBotLaneSafeReplacement(
  runtime: OrcaRuntimeService,
  bot: Pick<Bot, 'id' | 'chatSessionId' | 'shares'>,
  lane: BotLane,
  laneState: BotLaneStore,
  sessionId: string,
  options?: LaneSafeReplaceOptions
): Promise<{ safe: true; fence: LaneSafetyFence } | { safe: false }> {
  const host = getStructuredAgentSessionHost()
  if (!hostChatIsIdle(host, sessionId)) {
    return { safe: false }
  }
  if (typeof host.currentWork === 'function') {
    try {
      const liveWork = await host.currentWork(sessionId)
      if (liveWork.working() || liveWork.hasActionablePrompt()) {
        return { safe: false }
      }
    } catch {
      return { safe: false }
    }
  }
  const journalWitness = captureLaneJournalSyncWitness(host, sessionId)
  if (!journalWitness.validAtCapture) {
    journalWitness.dispose()
    return { safe: false }
  }
  const fail = (): { safe: false } => {
    journalWitness.dispose()
    return { safe: false }
  }
  try {
    const stateDir =
      options?.stateDirectory !== undefined
        ? options.stateDirectory
        : hostJournalStateDirectory(host)
    const protectNow = options?.protectManualWindowNow ?? null
    const cutoffMs =
      protectNow !== null ? protectNow - MANUAL_OWNER_MESSAGE_PROTECT_WINDOW_MS : undefined
    const shouldCheckJournal =
      Boolean(options?.requireJournal) || (await hasJournalDomainDatabaseFile(stateDir))
    if (shouldCheckJournal) {
      const journal = await tryReadLaneJournalSafety(stateDir, sessionId, cutoffMs)
      if (
        !journal.ok ||
        journal.snapshot.hasPendingPrompt ||
        journal.snapshot.hasQueuedMessages ||
        (protectNow !== null &&
          journal.snapshot.latestManualOwnerMessageAt !== null &&
          cutoffMs !== undefined &&
          journal.snapshot.latestManualOwnerMessageAt >= cutoffMs) ||
        !journalWitness.verifyStillUnchanged()
      ) {
        return fail()
      }
    }
    const rootOf = (id: string) => runtime.botItems?.chatRootOf?.(id) ?? id
    // Retired generations' leftover debt must not block replacing the current generation.
    const currentMembers = laneState.memberships.filter(
      (m) => m.laneId === lane.id && m.status === 'current'
    )
    const roots = new Set<string>()
    for (const id of [sessionId, lane.currentChatId, ...currentMembers.map((m) => m.chatId)]) {
      if (!id) {
        continue
      }
      roots.add(rootOf(id))
      roots.add(id)
    }
    const homeId = lane.slug === 'home' ? botHome(bot, lane.homeOf) : null
    if (homeId) {
      roots.add(rootOf(homeId))
    }
    const initialItemWritesRev = runtime.botItems?.itemWrites?.value
    const itemStore = runtime.botItems?.openedStore?.() ?? runtime.botItems?.store?.()
    if (!itemStore || initialItemWritesRev === undefined) {
      return fail()
    }
    const [laneActive, chatActive] = await Promise.all([
      itemStore.list({
        botId: bot.id,
        laneId: lane.id,
        statuses: ACTIVE_ITEM_STATUSES,
        limit: 1
      }),
      itemStore.list({
        botId: bot.id,
        chatIds: [...roots],
        statuses: ACTIVE_ITEM_STATUSES,
        limit: 1
      })
    ])
    if (laneActive.items.length > 0 || chatActive.items.length > 0) {
      return fail()
    }
    const orchDb = runtime.getOrchestrationDb?.()
    if (!orchDb) {
      return fail()
    }
    const baseOrcaIds = [...new Set([...roots, sessionId].filter(isOrcaSessionId))]
    if (hasActiveLaneOrchestrationDebtSync(orchDb, roots, baseOrcaIds, rootOf)) {
      return fail()
    }
    if (!journalWitness.verifyStillUnchanged()) {
      return fail()
    }
    let revision = orchDb.laneWorkRevision
    const verifySync = (): boolean =>
      runtime.botItems.itemWrites.value === initialItemWritesRev &&
      orchDb.laneWorkRevision === revision &&
      hostChatIsIdle(getStructuredAgentSessionHost(), sessionId) &&
      journalWitness.verifyStillUnchanged()
    const prepareClose = (nextId: string): boolean => {
      // The handover may have moved finished Runs. Recheck both generations before publishing.
      const allRoots = new Set([...roots, nextId, rootOf(nextId)])
      const ids = [...new Set([...baseOrcaIds, ...allRoots].filter(isOrcaSessionId))]
      if (hasActiveLaneOrchestrationDebtSync(orchDb, allRoots, ids, rootOf)) {
        return false
      }
      revision = orchDb.laneWorkRevision
      return verifySync()
    }
    return {
      safe: true,
      fence: { prepareClose, verifySync, dispose: () => journalWitness.dispose() }
    }
  } catch {
    return fail()
  }
}

export async function verifyBotLaneSafeToReplace(
  ...args: Parameters<typeof prepareBotLaneSafeReplacement>
): Promise<boolean> {
  const prepared = await prepareBotLaneSafeReplacement(...args)
  if (prepared.safe) {
    prepared.fence.dispose()
    return true
  }
  return false
}
