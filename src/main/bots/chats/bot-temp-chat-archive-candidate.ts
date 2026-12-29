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
  decideBotTempChatArchive
} from '../../../shared/bots/bot-temp-chat-archive'
import { isOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import {
  clearedInto,
  resolveLineageRunningSession,
  type AgentSessionRecordReader
} from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { sessionTabPlaceCheck } from '../../runtime/orchestration/mailbox/routing/structured-session-mail-address'
import type { BotItemsRevision } from '../items/bot-item-write-revisions'
import type { BotItemsRemote } from '../items/bot-items-ops'
import { isThreadLinkedChat, sideChatOwesNothingSync } from './bot-finished-chat-close'
import {
  chatUsedSince,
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
  storeReader: AgentSessionRecordReader
  itemsStore: BotItemsRemote
  laneState: BotLaneStore
  archiveByKey: Map<string, BotChatArchive>
  now: number
  rootOf: (id: string) => string
}

export function createTempChatArchivePassState(input: {
  runtime: OrcaRuntimeService
  host: StructuredAgentSessionHost
  storeReader: AgentSessionRecordReader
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
  return { ...candidate, record: live.record }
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
  const revisionsUnchanged = (): boolean =>
    runtime.botItems?.itemWrites?.value === readSnapshot.itemWritesValue &&
    laneWorkRevisionOf(runtime) === readSnapshot.laneWorkRevision &&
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
      !hostChatArchiveWorkBlocked(host, candidate.sessionId) &&
      sessionTabPlaceCheck(storeReader)(candidate.sessionId) !== 'tab' &&
      host.reads.subscriberCount(candidate.sessionId) === 0 &&
      !isThreadLinkedChat(runtime, candidate.chatIds) &&
      sideChatOwesNothingSync(runtime, bot.id, fromIds, matchIds),
    outcome: { kind: 'archived', rootId: candidate.rootId },
    matchedFacts: items,
    closedAt: decision.closedAt
  }
}
