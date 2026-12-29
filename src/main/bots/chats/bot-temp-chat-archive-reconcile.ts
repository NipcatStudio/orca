// Reconciles temp-chat archives from bounded or trigger-scoped scans.
import { yieldToEventLoop } from '#shared/concurrency/event-loop-yield'
import type { Bot } from '../../../shared/bot-types'
import type { BotChatArchiveUpdate } from '../../../shared/bots/bot-lanes'
import { isOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  createCanonicalOrcaSessionResolver,
  createChatOrcaSessionIdResolver
} from '../../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { readAgentSessionRecordStore } from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { BotItemsRemote } from '../items/bot-items-ops'
import {
  reconcileTempChatCandidate,
  createTempChatArchivePassState,
  type BotTempChatArchiveCursor,
  type BotTempChatArchiveResult
} from './bot-temp-chat-archive-candidate'
import {
  automationIdsByChat,
  collectTempChatCandidatesForChat,
  createTempChatScanContext,
  scanTempChatCandidates,
  type TempChatCandidate
} from './bot-temp-chat-archive-scan'

export type {
  BotTempChatArchiveCursor,
  BotTempChatArchiveResult
} from './bot-temp-chat-archive-candidate'

export type BotTempChatArchiveOptions = {
  botIds?: readonly string[]
  chatIds?: readonly string[]
  /** Maximum candidates examined by a full scan pass; omitted examines all. */
  maxCandidates?: number
  /** Maximum workspace records examined by a full scan pass; defaults from maxCandidates. */
  maxRecords?: number
  /** Bot and record offset a bounded full scan pass resumes at. */
  cursor?: BotTempChatArchiveCursor
}

const RECONCILE_YIELD_EVERY = 10
const STALE_ARCHIVE_CLEANUP_BATCH = 100

const limitOf = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : undefined

/** Archives or restores a bot's temp chats once their linked items close (or reopen). One pass is
 *  idempotent: an already archived chat is only touched when new open work or a newer send arrives. */
export async function reconcileBotTempChatArchives(
  runtime: OrcaRuntimeService,
  options: BotTempChatArchiveOptions = {}
): Promise<BotTempChatArchiveResult> {
  const empty: BotTempChatArchiveResult = { archived: [], restored: [] }
  const host = getStructuredAgentSessionHost()
  if (!host || host.deps.store.readOnly) {
    return empty
  }
  const storeReader = readAgentSessionRecordStore()
  if (!storeReader) {
    return empty
  }
  const profileStore = runtime.requireStore?.()
  if (
    typeof profileStore?.applyBotChatArchives !== 'function' ||
    typeof profileStore?.getBotLanes !== 'function'
  ) {
    return empty
  }
  let itemsStore: BotItemsRemote | null = null
  try {
    itemsStore = (await runtime.botItems?.existingStore?.(false)) ?? null
  } catch {
    return empty
  }
  if (!itemsStore) {
    return empty
  }
  const laneState = profileStore.getBotLanes()
  const bots = runtime.bots
    .list()
    .filter((bot) => !options.botIds || options.botIds.includes(bot.id))
  if (bots.length === 0) {
    return empty
  }
  const conversationRoot = createChatOrcaSessionIdResolver(storeReader)
  const canonicalRoot = createCanonicalOrcaSessionResolver(storeReader)
  const rootOf = (id: string): string => (isOrcaSessionId(id) ? canonicalRoot(id) : id)
  const state = createTempChatArchivePassState({
    runtime,
    host,
    storeReader,
    itemsStore,
    laneState,
    now: Date.now(),
    rootOf
  })
  let processed = 0
  const processCandidates = async (
    bot: Bot,
    candidates: readonly TempChatCandidate[]
  ): Promise<void> => {
    if (candidates.length === 0) {
      return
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
      return
    }
    for (const candidate of candidates) {
      if (processed > 0 && processed % RECONCILE_YIELD_EVERY === 0) {
        await yieldToEventLoop()
      }
      processed += 1
      await reconcileTempChatCandidate(state, bot, candidate, facts)
    }
  }
  if (options.chatIds !== undefined) {
    const chatIds = [...new Set(options.chatIds)]
    for (const bot of bots) {
      const automationIds = automationIdsByChat(runtime, bot, conversationRoot)
      const context = createTempChatScanContext(runtime, bot, storeReader, laneState, automationIds)
      await processCandidates(bot, collectTempChatCandidatesForChat(context, chatIds))
    }
  } else {
    const cursor = options.cursor
    let startIndex = cursor ? bots.findIndex((bot) => bot.id === cursor.botId) : 0
    if (startIndex < 0) {
      startIndex = 0
    }
    let scanTruncated = false
    if (cursor?.scanComplete !== true) {
      const maxCandidates = limitOf(options.maxCandidates)
      const maxRecords =
        limitOf(options.maxRecords) ?? (maxCandidates === undefined ? undefined : maxCandidates * 4)
      let remainingCandidates = maxCandidates ?? Infinity
      let remainingRecords = maxRecords ?? Infinity
      let nextScanCursor: BotTempChatArchiveCursor | undefined
      for (let index = startIndex; index < bots.length; index += 1) {
        const bot = bots[index]!
        if (index > startIndex && (remainingCandidates <= 0 || remainingRecords <= 0)) {
          nextScanCursor = { botId: bot.id, recordOffset: 0 }
          break
        }
        const startOffset = index === startIndex && cursor ? Math.max(0, cursor.recordOffset) : 0
        if (remainingCandidates <= 0 || remainingRecords <= 0) {
          nextScanCursor = { botId: bot.id, recordOffset: startOffset }
          break
        }
        const automationIds = automationIdsByChat(runtime, bot, conversationRoot)
        const context = createTempChatScanContext(
          runtime,
          bot,
          storeReader,
          laneState,
          automationIds
        )
        const scan = scanTempChatCandidates(context, {
          startRecordOffset: startOffset,
          maxCandidates: remainingCandidates,
          maxRecords: remainingRecords
        })
        remainingCandidates -= scan.candidates.length
        remainingRecords -= scan.recordsScanned
        await processCandidates(bot, scan.candidates)
        if (!scan.exhausted) {
          nextScanCursor = { botId: bot.id, recordOffset: scan.nextRecordOffset }
          break
        }
      }
      if (nextScanCursor) {
        scanTruncated = true
        state.result.nextCursor = nextScanCursor
      }
    }
    let cleaned = 0
    if (!scanTruncated && storeReader.conversationCount?.() !== 0) {
      const selectedBots = new Set(bots.map((bot) => bot.id))
      const touched = new Set(state.updates.map((update) => `${update.botId}\0${update.chatId}`))
      const exists = (id: string): boolean => {
        try {
          return storeReader.getRecord(id) !== null
        } catch {
          return false
        }
      }
      const archivedRecordExists = (chatId: string): boolean =>
        exists(chatId) ||
        exists(conversationRoot(chatId)) ||
        (isOrcaSessionId(chatId) && exists(canonicalRoot(chatId)))
      const entries = (laneState.archivedChats ?? []).filter((entry) =>
        selectedBots.has(entry.botId)
      )
      let offset = Math.max(0, Math.floor(cursor?.archiveOffset ?? 0))
      let checked = 0
      for (; offset < entries.length && checked < STALE_ARCHIVE_CLEANUP_BATCH; offset += 1) {
        const entry = entries.at(offset)!
        checked += 1
        if (archivedRecordExists(entry.chatId)) {
          continue
        }
        const key = `${entry.botId}\0${entry.chatId}`
        if (touched.has(key)) {
          continue
        }
        state.updates.push({ botId: entry.botId, chatId: entry.chatId, archive: null })
        touched.add(key)
        state.archiveByKey.delete(key)
        cleaned += 1
      }
      if (offset < entries.length) {
        state.result.nextCursor = {
          botId: bots.at(-1)!.id,
          recordOffset: 0,
          scanComplete: true,
          archiveOffset: Math.max(0, offset - cleaned)
        }
      }
    }
    if (cleaned > 0) {
      console.info('[bots] cleaned up stale temp chat archives', { count: cleaned })
    }
  }
  if (state.updates.length > 0) {
    const prefiltered = state.updates.filter((update) => state.updateGuards.get(update)?.() ?? true)
    let applied = new Set<BotChatArchiveUpdate>()
    if (prefiltered.length > 0) {
      const accepted = applied
      let checkedInside = false
      await profileStore.applyBotChatArchives(prefiltered, {
        accept: (update) => {
          checkedInside = true
          const guard = state.updateGuards.get(update)
          const ok = guard ? guard() : true
          if (ok) {
            accepted.add(update)
          }
          return ok
        }
      })
      if (!checkedInside) {
        applied = new Set(prefiltered)
      }
      if (applied.size > 0) {
        runtime.notifyBotsChanged?.({
          botIds: [...new Set([...applied].map((update) => update.botId))],
          kinds: ['chats']
        })
      }
    }
    if (state.updateOutcomes.size > 0) {
      const archivedRoots = new Set(
        [...applied].flatMap((update) => {
          const outcome = state.updateOutcomes.get(update)
          return outcome?.kind === 'archived' ? [outcome.rootId] : []
        })
      )
      const restoredRoots = new Set(
        [...applied].flatMap((update) => {
          const outcome = state.updateOutcomes.get(update)
          return outcome?.kind === 'restored' ? [outcome.rootId] : []
        })
      )
      state.result.archived = state.result.archived.filter((id) => archivedRoots.has(id))
      state.result.restored = state.result.restored.filter((id) => restoredRoots.has(id))
    }
  }
  return state.result
}
