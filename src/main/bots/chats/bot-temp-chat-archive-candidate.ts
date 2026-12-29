// Evaluates one temp-chat candidate and proposes the archive decision it implies.
import type { Bot } from '../../../shared/bot-types'
import type {
  BotChatArchive,
  BotChatArchiveUpdate,
  BotLaneStore
} from '../../../shared/bots/bot-lanes'
import {
  botChatArchiveActive,
  botTempChatReferenceMatches,
  decideBotTempChatArchive,
  parseBotTempChatItemReference
} from '../../../shared/bots/bot-temp-chat-archive'
import { isOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { createChatOrcaSessionIdResolver } from '../../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import {
  clearedInto,
  resolveLineageRunningSession,
  type AgentSessionRecordReader,
  type IndexedAgentSessionRecordReader
} from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { sessionTabPlaceCheck } from '../../runtime/orchestration/mailbox/routing/structured-session-mail-address'
import type { BotItemsRevision } from '../items/bot-item-write-revisions'
import type { BotItemsRemote } from '../items/bot-items-ops'
import { isThreadLinkedChat, sideChatOwesNothingSync } from './bot-finished-chat-close'
import {
  automationIdsByChat,
  chatUsedSince,
  collectTempChatCandidatesForChat,
  createTempChatScanContext,
  hostChatArchiveWorkBlocked,
  tempChatArchiveBlocked,
  type TempChatCandidate
} from './bot-temp-chat-archive-scan'

export type BotTempChatArchiveResult = {
  archived: string[]
  restored: string[]
  /** Set only by a bounded pass that stopped before covering every selected conversation. */
  nextCursor?: BotTempChatArchiveCursor
}

export type BotTempChatArchiveCursor = {
  botId: string
  recordOffset: number
  /** Full scan covered its bots; only batched stale-archive cleanup remains. */
  scanComplete?: boolean
  /** Next selected archive entry for batched stale cleanup. */
  archiveOffset?: number
}

export type TempChatArchivePassState = {
  runtime: OrcaRuntimeService
  host: StructuredAgentSessionHost
  storeReader: IndexedAgentSessionRecordReader
  itemsStore: BotItemsRemote
  laneState: BotLaneStore
  archiveByKey: Map<string, BotChatArchive>
  now: number
  rootOf: (id: string) => string
}

export function createTempChatArchivePassState(input: {
  runtime: OrcaRuntimeService
  host: StructuredAgentSessionHost
  storeReader: IndexedAgentSessionRecordReader
  itemsStore: BotItemsRemote
  laneState: BotLaneStore
  now: number
  rootOf: (id: string) => string
}): TempChatArchivePassState {
  return {
    ...input,
    archiveByKey: new Map(
      (input.laneState.archivedChats ?? []).map((entry) => [
        `${entry.botId}\0${entry.chatId}`,
        entry
      ])
    )
  }
}

export type BotTempChatArchiveReadSnapshot = {
  itemWritesValue: number | undefined
  laneWorkRevision: number | null
}

export type TempChatArchiveCandidateProposal = {
  bot: Bot
  candidate: TempChatCandidate
  update: BotChatArchiveUpdate
  guard: () => boolean
  sessionCurrent: () => boolean
  outcome: { kind: 'archived' | 'restored'; rootId: string }
  matchedFacts: readonly ArchiveItemFact[]
  closedAt: number | null
}

export type ArchiveItemFact = Awaited<ReturnType<BotItemsRemote['archiveItems']>>[number]

function laneWorkRevisionOf(runtime: OrcaRuntimeService): number | null {
  try {
    return runtime.getExistingOrchestrationDb()?.laneWorkRevision ?? null
  } catch {
    return null
  }
}

export function captureBotTempChatArchiveReadSnapshot(
  runtime: OrcaRuntimeService
): BotTempChatArchiveReadSnapshot {
  return {
    itemWritesValue: runtime.botItems?.itemWrites?.value,
    laneWorkRevision: laneWorkRevisionOf(runtime)
  }
}

export function botTempChatArchiveReadSnapshotCurrent(
  runtime: OrcaRuntimeService,
  snapshot: BotTempChatArchiveReadSnapshot
): boolean {
  return (
    runtime.botItems?.itemWrites?.value === snapshot.itemWritesValue &&
    laneWorkRevisionOf(runtime) === snapshot.laneWorkRevision
  )
}

function captureItemRevisions(
  runtime: OrcaRuntimeService,
  uids: readonly string[]
): BotItemsRevision | null {
  try {
    const writes = runtime.botItems?.itemWrites
    return typeof writes?.itemsRevision === 'function' ? writes.itemsRevision(uids) : null
  } catch {
    return null
  }
}

function itemRevisionsUnchanged(
  runtime: OrcaRuntimeService,
  revision: BotItemsRevision | null
): boolean {
  if (!revision) {
    return true
  }
  try {
    const writes = runtime.botItems?.itemWrites
    return typeof writes?.itemsUnchanged === 'function' ? writes.itemsUnchanged(revision) : true
  } catch {
    return false
  }
}

export function tempChatCandidateFacts(
  candidate: TempChatCandidate,
  facts: readonly ArchiveItemFact[]
): ArchiveItemFact[] {
  return facts.filter(
    (fact) =>
      candidate.chatIds.includes(fact.chatId) ||
      fact.automationIds.some((id) => candidate.automationIds.includes(id)) ||
      (candidate.reference !== null && botTempChatReferenceMatches(fact, candidate.reference))
  )
}

export function archiveFactFingerprint(facts: readonly ArchiveItemFact[]): string {
  return JSON.stringify(
    facts
      .map((fact) => ({
        uid: fact.uid,
        number: fact.number,
        chatId: fact.chatId,
        status: fact.status,
        closedAt: fact.closedAt,
        updatedAt: fact.updatedAt,
        automationIds: [...fact.automationIds].sort(),
        urls: [...fact.urls].sort()
      }))
      .sort((a, b) => a.uid.localeCompare(b.uid))
  )
}

export function refreshTempChatCandidate(
  candidate: TempChatCandidate,
  storeReader: AgentSessionRecordReader
): TempChatCandidate | null {
  const live = resolveLineageRunningSession(storeReader, candidate.rootId)
  if (
    live.kind !== 'here' ||
    !isOrcaSessionId(live.sessionId) ||
    live.sessionId !== candidate.sessionId ||
    clearedInto(live.record) !== null
  ) {
    return null
  }
  return {
    ...candidate,
    record: live.record,
    reference: parseBotTempChatItemReference(live.record.conversationName ?? '')
  }
}

/** Rebuilds a candidate's live record, title reference, lineage and automation links. */
export function rebuildTempChatCandidate(
  state: TempChatArchivePassState,
  bot: Bot,
  previous: TempChatCandidate
): TempChatCandidate | null {
  const conversationRoot = createChatOrcaSessionIdResolver(state.storeReader)
  const context = createTempChatScanContext(
    state.runtime,
    bot,
    state.storeReader,
    state.laneState,
    automationIdsByChat(state.runtime, bot, conversationRoot)
  )
  return (
    collectTempChatCandidatesForChat(context, previous.chatIds).find(
      (candidate) => candidate.rootId === previous.rootId
    ) ?? null
  )
}

export type BotTempChatArchiveFactsRead = {
  facts: ArchiveItemFact[]
  readSnapshot: BotTempChatArchiveReadSnapshot
}

const READ_FACTS_ATTEMPTS = 3

export async function readBotTempChatArchiveFacts(
  runtime: OrcaRuntimeService,
  itemsStore: BotItemsRemote,
  bot: Bot,
  candidates: readonly TempChatCandidate[]
): Promise<BotTempChatArchiveFactsRead | null> {
  const allChatIds = [...new Set(candidates.flatMap((candidate) => candidate.chatIds))]
  const allAutomationIds = [...new Set(candidates.flatMap((candidate) => candidate.automationIds))]
  const references = [
    ...new Map(
      candidates.flatMap((candidate) =>
        candidate.reference
          ? [
              [
                `${candidate.reference.itemNumber}:${candidate.reference.urlToken}`,
                candidate.reference
              ] as const
            ]
          : []
      )
    ).values()
  ]
  for (let attempt = 0; attempt < READ_FACTS_ATTEMPTS; attempt += 1) {
    const readSnapshot = captureBotTempChatArchiveReadSnapshot(runtime)
    try {
      const facts = await itemsStore.archiveItems(bot.id, allChatIds, allAutomationIds, references)
      if (!botTempChatArchiveReadSnapshotCurrent(runtime, readSnapshot)) {
        continue
      }
      return { facts, readSnapshot }
    } catch {
      return null
    }
  }
  return null
}

export function tempChatCandidateChanged(
  before: TempChatCandidate,
  after: TempChatCandidate
): boolean {
  const key = (candidate: TempChatCandidate): string =>
    JSON.stringify({
      rootId: candidate.rootId,
      sessionId: candidate.sessionId,
      chatIds: [...candidate.chatIds].sort(),
      automationIds: [...candidate.automationIds].sort(),
      reference: candidate.reference,
      excluded: candidate.excluded,
      conversationName: candidate.record.conversationName ?? '',
      reopenedAt: candidate.record.reopenedAt ?? 0,
      lastTurnAt: candidate.record.lastTurn?.at ?? 0
    })
  return key(before) !== key(after)
}

export async function evaluateTempChatCandidate(
  state: TempChatArchivePassState,
  bot: Bot,
  candidate: TempChatCandidate,
  facts: readonly ArchiveItemFact[],
  readSnapshot: BotTempChatArchiveReadSnapshot
): Promise<TempChatArchiveCandidateProposal | null> {
  const { runtime, host, storeReader, archiveByKey, now, rootOf } = state
  const items = tempChatCandidateFacts(candidate, facts)
  const itemRevisions = captureItemRevisions(
    runtime,
    items.map((fact) => fact.uid)
  )
  const recordStamp = storeReader.recordStamp?.(candidate.sessionId)
  const hasRecordStamp = typeof storeReader.recordStamp === 'function'
  const liveSessionCurrent = (): boolean => {
    const live = resolveLineageRunningSession(storeReader, candidate.rootId)
    return (
      live.kind === 'here' &&
      live.sessionId === candidate.sessionId &&
      (!hasRecordStamp || storeReader.recordStamp?.(candidate.sessionId) === recordStamp)
    )
  }
  const revisionsUnchanged = (): boolean =>
    botTempChatArchiveReadSnapshotCurrent(runtime, readSnapshot) &&
    itemRevisionsUnchanged(runtime, itemRevisions)
  let archive: BotChatArchive | undefined
  let archiveKey = candidate.rootId
  for (const id of [candidate.rootId, candidate.sessionId, ...candidate.chatIds]) {
    const found = archiveByKey.get(`${bot.id}\0${id}`)
    if (found) {
      archive = found
      archiveKey = found.chatId
      break
    }
  }
  const active = botChatArchiveActive(archive)
  let usedSince: boolean | null = false
  if (active && archive) {
    try {
      usedSince = await chatUsedSince(
        host,
        storeReader,
        candidate.record,
        candidate.sessionId,
        archive.archivedAt
      )
    } catch {
      usedSince = null
    }
  }
  let liveWork = false
  if (active && archive) {
    try {
      const fromIds = [
        ...new Set(
          [candidate.rootId, candidate.sessionId, ...candidate.chatIds].filter(isOrcaSessionId)
        )
      ]
      const matchIds = new Set<string>([
        ...candidate.chatIds,
        candidate.rootId,
        candidate.sessionId
      ])
      liveWork =
        hostChatArchiveWorkBlocked(host, candidate.sessionId) ||
        !sideChatOwesNothingSync(runtime, bot.id, fromIds, matchIds)
    } catch {
      liveWork = true
    }
  }
  const reopened = usedSince === true || liveWork
  const decision = decideBotTempChatArchive({
    archive,
    items: items.map((fact) => ({
      status: fact.status,
      closedAt: fact.closedAt,
      updatedAt: fact.updatedAt
    })),
    excluded: candidate.excluded,
    blocked: false,
    reopened
  })
  if (decision.kind === 'keep') {
    return null
  }
  if (decision.kind === 'restore') {
    if (!archive || !botChatArchiveActive(archive)) {
      return null
    }
    const restored = {
      ...archive,
      restoredAt: Math.max(now, archive.archivedAt)
    }
    const update: BotChatArchiveUpdate = {
      botId: bot.id,
      chatId: archiveKey,
      archive: restored
    }
    return {
      bot,
      candidate,
      update,
      guard: revisionsUnchanged,
      sessionCurrent: liveSessionCurrent,
      outcome: { kind: 'restored', rootId: candidate.rootId },
      matchedFacts: items,
      closedAt: null
    }
  }
  let blocked = true
  try {
    blocked = await tempChatArchiveBlocked({
      runtime,
      host,
      bot,
      store: storeReader,
      candidate,
      closedAt: decision.closedAt,
      rootOf
    })
  } catch {
    blocked = true
  }
  if (blocked) {
    return null
  }
  const archivedAt = Math.max(now, archive?.restoredAt !== undefined ? archive.restoredAt + 1 : 0)
  const next = {
    botId: bot.id,
    chatId: archiveKey,
    archivedAt
  }
  const fromIds = [
    ...new Set(
      [candidate.rootId, candidate.sessionId, ...candidate.chatIds].filter(isOrcaSessionId)
    )
  ]
  const matchIds = new Set<string>([...candidate.chatIds, candidate.rootId, candidate.sessionId])
  const update: BotChatArchiveUpdate = {
    botId: bot.id,
    chatId: archiveKey,
    archive: next
  }
  return {
    bot,
    candidate,
    update,
    guard: () =>
      revisionsUnchanged() &&
      liveSessionCurrent() &&
      !hostChatArchiveWorkBlocked(host, candidate.sessionId) &&
      sessionTabPlaceCheck(storeReader)(candidate.sessionId) !== 'tab' &&
      host.reads.subscriberCount(candidate.sessionId) === 0 &&
      !isThreadLinkedChat(runtime, candidate.chatIds) &&
      sideChatOwesNothingSync(runtime, bot.id, fromIds, matchIds),
    sessionCurrent: liveSessionCurrent,
    outcome: { kind: 'archived', rootId: candidate.rootId },
    matchedFacts: items,
    closedAt: decision.closedAt
  }
}
