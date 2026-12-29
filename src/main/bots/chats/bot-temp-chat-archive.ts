// Archives a bot's ephemeral (non-lane) chats once every item tied to them is terminal, and restores
// them when new work or a person reopens the conversation. Only archive metadata changes; messages,
// items and history stay untouched.
import type { Bot } from '../../../shared/bot-types'
import type { BotChatArchive, BotChatArchiveUpdate } from '../../../shared/bots/bot-lanes'
import {
  botChatArchiveActive,
  botTempChatReferenceMatches,
  decideBotTempChatArchive
} from '../../../shared/bots/bot-temp-chat-archive'
import { isOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  createChatOrcaSessionIdResolver,
  createCanonicalOrcaSessionResolver
} from '../../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { readAgentSessionRecordStore } from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { hostChatIsIdle } from '../bot-lane-idle-guard'
import type { BotItemsRemote } from '../items/bot-items-ops'
import {
  automationIdsByChat,
  chatUsedSince,
  collectTempChatCandidates,
  tempChatArchiveBlocked
} from './bot-temp-chat-archive-scan'
import { sideChatOwesNothingSync } from './bot-finished-chat-close'

export type BotTempChatArchiveResult = {
  archived: string[]
  restored: string[]
}

let reconcileQueue: Promise<void> = Promise.resolve()

/** Archives or restores a bot's temp chats once their linked items close (or reopen). One pass is
 *  idempotent: an already archived chat is only touched when new open work or a newer send arrives. */
export async function reconcileBotTempChatArchives(
  runtime: OrcaRuntimeService,
  options: { botIds?: readonly string[]; chatIds?: readonly string[] } = {}
): Promise<BotTempChatArchiveResult> {
  const result: BotTempChatArchiveResult = { archived: [], restored: [] }
  const host = getStructuredAgentSessionHost()
  if (!host || host.deps.store.readOnly) {
    return result
  }
  const storeReader = readAgentSessionRecordStore()
  if (!storeReader) {
    return result
  }
  const profileStore = runtime.requireStore?.()
  if (
    typeof profileStore?.applyBotChatArchives !== 'function' ||
    typeof profileStore?.getBotLanes !== 'function'
  ) {
    return result
  }
  let itemsStore: BotItemsRemote | null = null
  try {
    itemsStore = (await runtime.botItems?.existingStore?.(false)) ?? null
  } catch {
    return result
  }
  if (!itemsStore) {
    return result
  }
  const laneState = profileStore.getBotLanes()
  const bots = runtime.bots
    .list()
    .filter((bot) => !options.botIds || options.botIds.includes(bot.id))
  if (bots.length === 0) {
    return result
  }
  const conversationRoot = createChatOrcaSessionIdResolver(storeReader)
  const canonicalRoot = createCanonicalOrcaSessionResolver(storeReader)
  const rootOf = (id: string): string => (isOrcaSessionId(id) ? canonicalRoot(id) : id)
  const selectedChats = options.chatIds
    ? new Set(options.chatIds.flatMap((id) => [id, conversationRoot(id)]))
    : null
  const archiveByKey = new Map(
    (laneState.archivedChats ?? []).map((entry) => [`${entry.botId}\0${entry.chatId}`, entry])
  )
  const updates: BotChatArchiveUpdate[] = []
  const now = Date.now()
  for (const bot of bots) {
    const automationIds = automationIdsByChat(runtime, bot, conversationRoot)
    const candidates = collectTempChatCandidates(
      runtime,
      bot,
      storeReader,
      laneState,
      automationIds
    ).filter(
      (candidate) =>
        !selectedChats ||
        candidate.chatIds.some((id) => selectedChats.has(id)) ||
        selectedChats.has(candidate.rootId)
    )
    if (candidates.length === 0) {
      continue
    }
    const allChatIds = [...new Set(candidates.flatMap((candidate) => candidate.chatIds))]
    const allAutomationIds = [
      ...new Set(candidates.flatMap((candidate) => candidate.automationIds))
    ]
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
    let facts: Awaited<ReturnType<BotItemsRemote['archiveItems']>>
    try {
      facts = await itemsStore.archiveItems(bot.id, allChatIds, allAutomationIds, references)
    } catch {
      continue
    }
    for (const candidate of candidates) {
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
      let decision = decideBotTempChatArchive({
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
        continue
      }
      if (decision.kind === 'restore') {
        if (!archive || !botChatArchiveActive(archive)) {
          continue
        }
        const restored = {
          ...archive,
          restoredAt: Math.max(now, archive.archivedAt)
        }
        updates.push({ botId: bot.id, chatId: archiveKey, archive: restored })
        archiveByKey.set(`${bot.id}\0${archiveKey}`, restored)
        result.restored.push(candidate.rootId)
        continue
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
        continue
      }
      const archivedAt = Math.max(
        now,
        archive?.restoredAt !== undefined ? archive.restoredAt + 1 : 0
      )
      const next = {
        botId: bot.id,
        chatId: archiveKey,
        archivedAt
      }
      updates.push({ botId: bot.id, chatId: archiveKey, archive: next })
      archiveByKey.set(`${bot.id}\0${archiveKey}`, next)
      result.archived.push(candidate.rootId)
    }
  }
  if (updates.length > 0) {
    await profileStore.applyBotChatArchives(updates)
    runtime.notifyBotsChanged?.({
      botIds: [...new Set(updates.map((update) => update.botId))],
      kinds: ['chats']
    })
  }
  return result
}

/** Restores one archived temp chat; history stays, and only a newer closed item archives it again. */
export async function restoreBotTempChat(
  runtime: OrcaRuntimeService,
  bot: Bot,
  rawChatId: string
): Promise<{ chatId: string; restored: boolean }> {
  const profileStore = runtime.requireStore?.()
  if (
    typeof profileStore?.applyBotChatArchives !== 'function' ||
    typeof profileStore?.getBotLanes !== 'function'
  ) {
    return { chatId: rawChatId, restored: false }
  }
  const records = readAgentSessionRecordStore()
  const conversationRoot = records
    ? createChatOrcaSessionIdResolver(records)
    : (id: string) => runtime.botItems?.chatRootOf?.(id) ?? id
  const chatId = conversationRoot(rawChatId)
  const archive = (profileStore.getBotLanes().archivedChats ?? []).find(
    (entry) =>
      entry.botId === bot.id &&
      (entry.chatId === chatId ||
        entry.chatId === rawChatId ||
        conversationRoot(entry.chatId) === chatId)
  )
  if (!archive || !botChatArchiveActive(archive)) {
    return { chatId: archive?.chatId ?? chatId, restored: false }
  }
  const now = Date.now()
  await profileStore.applyBotChatArchives([
    {
      botId: bot.id,
      chatId: archive.chatId,
      archive: { ...archive, restoredAt: Math.max(now, archive.archivedAt) }
    }
  ])
  runtime.notifyBotsChanged?.({ botIds: [bot.id], kinds: ['chats'] })
  return { chatId: archive.chatId, restored: true }
}

/** Archives cleaned-up temp chats at startup without waiting for an item close. */
export function scheduleBotTempChatArchiveReconcile(runtime: OrcaRuntimeService): void {
  const host = getStructuredAgentSessionHost()
  if (!host || host.deps.store.readOnly) {
    return
  }
  reconcileQueue = reconcileQueue
    .then(async () => {
      await reconcileBotTempChatArchives(runtime)
    })
    .catch((error: unknown) => {
      console.warn('[bots] could not reconcile temp chat archives', error)
    })
}
