// Applies the archive decision for one temp-chat candidate and records its update.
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
import type { AgentSessionRecordReader } from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { hostChatIsIdle } from '../bot-lane-idle-guard'
import type { BotItemsRemote } from '../items/bot-items-ops'
import {
  chatUsedSince,
  tempChatArchiveBlocked,
  type TempChatCandidate
} from './bot-temp-chat-archive-scan'
import { sideChatOwesNothingSync } from './bot-finished-chat-close'

export type BotTempChatArchiveResult = {
  archived: string[]
  restored: string[]
  /** Set only by a bounded pass that stopped before covering every selected conversation. */
  nextCursor?: BotTempChatArchiveCursor
}

export type BotTempChatArchiveCursor = {
  botId: string
  recordOffset: number
}

export type TempChatArchivePassState = {
  runtime: OrcaRuntimeService
  host: StructuredAgentSessionHost
  storeReader: AgentSessionRecordReader
  itemsStore: BotItemsRemote
  laneState: BotLaneStore
  archiveByKey: Map<string, BotChatArchive>
  updates: BotChatArchiveUpdate[]
  result: BotTempChatArchiveResult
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
    ),
    updates: [],
    result: { archived: [], restored: [] }
  }
}

type ArchiveItemFact = Awaited<ReturnType<BotItemsRemote['archiveItems']>>[number]

export async function reconcileTempChatCandidate(
  state: TempChatArchivePassState,
  bot: Bot,
  candidate: TempChatCandidate,
  facts: readonly ArchiveItemFact[]
): Promise<void> {
  const { runtime, host, storeReader, archiveByKey, updates, result, now, rootOf } = state
  const items = facts.filter(
    (fact) =>
      candidate.chatIds.includes(fact.chatId) ||
      fact.automationIds.some((id) => candidate.automationIds.includes(id)) ||
      (candidate.reference !== null && botTempChatReferenceMatches(fact, candidate.reference))
  )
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
      const status = host.readStatusSummary(candidate.sessionId)
      liveWork =
        !hostChatIsIdle(host, candidate.sessionId) ||
        status?.status === 'attention' ||
        status?.awaitsAnswer === true ||
        Boolean(status?.usageLimitContinue) ||
        !sideChatOwesNothingSync(runtime, bot.id, fromIds, matchIds)
    } catch {
      liveWork = false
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
    return
  }
  if (decision.kind === 'restore') {
    if (!archive || !botChatArchiveActive(archive)) {
      return
    }
    const restored = {
      ...archive,
      restoredAt: Math.max(now, archive.archivedAt)
    }
    updates.push({ botId: bot.id, chatId: archiveKey, archive: restored })
    archiveByKey.set(`${bot.id}\0${archiveKey}`, restored)
    result.restored.push(candidate.rootId)
    return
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
    return
  }
  const archivedAt = Math.max(now, archive?.restoredAt !== undefined ? archive.restoredAt + 1 : 0)
  const next = {
    botId: bot.id,
    chatId: archiveKey,
    archivedAt
  }
  updates.push({ botId: bot.id, chatId: archiveKey, archive: next })
  archiveByKey.set(`${bot.id}\0${archiveKey}`, next)
  result.archived.push(candidate.rootId)
}
