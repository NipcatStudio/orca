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
  archiveFactFingerprint,
  botTempChatArchiveReadSnapshotCurrent,
  createTempChatArchivePassState,
  evaluateTempChatCandidate,
  readBotTempChatArchiveFacts,
  rebuildTempChatCandidates,
  tempChatCandidateChanged,
  tempChatCandidateFacts,
  type BotTempChatArchiveCursor,
  type BotTempChatArchiveFactsRead,
  type BotTempChatArchiveResult,
  type TempChatArchiveCandidateProposal
} from './bot-temp-chat-archive-candidate'
import {
  automationIdsByChat,
  collectTempChatCandidatesForChat,
  createTempChatScanContext,
  scanTempChatCandidates,
  tempChatArchiveBlocked,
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
const CANDIDATE_COMMIT_ATTEMPTS = 3
const MAX_ROOT_RESCANS = 2

const limitOf = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : undefined

type Revalidation = 'ok' | 'retry' | 'blocked'

type SettledProposal =
  | { kind: 'valid'; proposal: TempChatArchiveCandidateProposal }
  | { kind: 'invalid'; proposal: TempChatArchiveCandidateProposal }
  | { kind: 'keep' }

/** Archives or restores a bot's temp chats once their linked items close (or reopen). One pass is
 *  idempotent: an already archived chat is only touched when new open work or a newer send arrives. */
export async function reconcileBotTempChatArchives(
  runtime: OrcaRuntimeService,
  options: BotTempChatArchiveOptions = {}
): Promise<BotTempChatArchiveResult> {
  return reconcileBotTempChatArchivesAtDepth(runtime, options, 0)
}

async function reconcileBotTempChatArchivesAtDepth(
  runtime: OrcaRuntimeService,
  options: BotTempChatArchiveOptions,
  requeueDepth: number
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
  const rawProposals: TempChatArchiveCandidateProposal[] = []
  const cleanupUpdates: BotChatArchiveUpdate[] = []
  const invalidRoots = new Map<string, Set<string>>()
  const rememberInvalidRoot = (candidate: TempChatCandidate): void => {
    const ids = invalidRoots.get(candidate.bot.id) ?? new Set<string>()
    for (const id of candidate.chatIds) {
      ids.add(id)
    }
    invalidRoots.set(candidate.bot.id, ids)
  }
  const recheckKept = (
    bot: Bot,
    kept: readonly TempChatCandidate[],
    read: BotTempChatArchiveFactsRead
  ): void => {
    if (kept.length === 0) {
      return
    }
    if (!botTempChatArchiveReadSnapshotCurrent(runtime, read.readSnapshot)) {
      kept.forEach(rememberInvalidRoot)
      return
    }
    const fresh = rebuildTempChatCandidates(state, bot, kept)
    for (const candidate of kept) {
      const latest = fresh.get(candidate.rootId)
      if (latest && tempChatCandidateChanged(candidate, latest)) {
        rememberInvalidRoot(latest)
      }
    }
  }
  let processed = 0
  const processCandidates = async (
    bot: Bot,
    candidates: readonly TempChatCandidate[]
  ): Promise<void> => {
    if (candidates.length === 0) {
      return
    }
    const read = await readBotTempChatArchiveFacts(runtime, itemsStore, bot, candidates)
    if (read === 'invalidated') {
      candidates.forEach(rememberInvalidRoot)
      return
    }
    if (!read) {
      return
    }
    const kept: TempChatCandidate[] = []
    for (const candidate of candidates) {
      if (processed > 0 && processed % RECONCILE_YIELD_EVERY === 0) {
        await yieldToEventLoop()
      }
      processed += 1
      const proposal = await evaluateTempChatCandidate(
        state,
        bot,
        candidate,
        read.facts,
        read.readSnapshot
      )
      if (proposal) {
        rawProposals.push(proposal)
      } else {
        kept.push(candidate)
      }
    }
    recheckKept(bot, kept, read)
  }
  let scanCursor: BotTempChatArchiveCursor | undefined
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
        scanCursor = nextScanCursor
      }
    }
    let cleaned = 0
    if (!scanTruncated && storeReader.conversationCount?.() !== 0) {
      const selectedBots = new Set(bots.map((bot) => bot.id))
      const touched = new Set(
        rawProposals.map((proposal) => `${proposal.update.botId}\0${proposal.update.chatId}`)
      )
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
        cleanupUpdates.push({ botId: entry.botId, chatId: entry.chatId, archive: null })
        touched.add(key)
        cleaned += 1
      }
      if (offset < entries.length) {
        scanCursor = {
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
  const revalidateProposal = async (
    proposal: TempChatArchiveCandidateProposal,
    freshCandidate: TempChatCandidate
  ): Promise<Revalidation> => {
    const read = await readBotTempChatArchiveFacts(runtime, itemsStore, proposal.bot, [
      freshCandidate
    ])
    if (!read || read === 'invalidated') {
      return 'retry'
    }
    const matched = tempChatCandidateFacts(freshCandidate, read.facts)
    if (
      tempChatCandidateChanged(proposal.candidate, freshCandidate) ||
      archiveFactFingerprint(matched) !== archiveFactFingerprint(proposal.matchedFacts) ||
      !proposal.guard()
    ) {
      return 'retry'
    }
    if (proposal.outcome.kind === 'archived') {
      let blocked = true
      try {
        blocked = await tempChatArchiveBlocked({
          runtime,
          host,
          bot: proposal.bot,
          store: storeReader,
          candidate: freshCandidate,
          closedAt: proposal.closedAt ?? 0,
          rootOf
        })
      } catch {
        blocked = true
      }
      if (blocked) {
        return 'blocked'
      }
    }
    return 'ok'
  }
  const settleProposal = async (
    initial: TempChatArchiveCandidateProposal
  ): Promise<SettledProposal> => {
    let current = initial
    for (let attempt = 0; attempt < CANDIDATE_COMMIT_ATTEMPTS; attempt += 1) {
      const freshCandidate = rebuildTempChatCandidates(state, current.bot, [current.candidate]).get(
        current.candidate.rootId
      )
      if (!freshCandidate) {
        return { kind: 'keep' }
      }
      const check = await revalidateProposal(current, freshCandidate)
      if (check === 'ok') {
        return { kind: 'valid', proposal: current }
      }
      if (check === 'blocked') {
        return { kind: 'keep' }
      }
      if (attempt === CANDIDATE_COMMIT_ATTEMPTS - 1) {
        return { kind: 'invalid', proposal: current }
      }
      const read = await readBotTempChatArchiveFacts(runtime, itemsStore, current.bot, [
        freshCandidate
      ])
      if (!read || read === 'invalidated') {
        return { kind: 'invalid', proposal: current }
      }
      const next = await evaluateTempChatCandidate(
        state,
        current.bot,
        freshCandidate,
        read.facts,
        read.readSnapshot
      )
      if (!next) {
        recheckKept(current.bot, [freshCandidate], read)
        return { kind: 'keep' }
      }
      current = next
    }
    return { kind: 'invalid', proposal: current }
  }
  const settled: TempChatArchiveCandidateProposal[] = []
  const rememberRejectedRoot = (proposal: TempChatArchiveCandidateProposal): void => {
    if (proposal.outcome.kind === 'archived' && !proposal.sessionCurrent()) {
      return
    }
    rememberInvalidRoot(proposal.candidate)
  }
  for (const proposal of rawProposals) {
    const outcome = await settleProposal(proposal)
    if (outcome.kind === 'valid') {
      settled.push(outcome.proposal)
    } else if (outcome.kind === 'invalid') {
      rememberRejectedRoot(outcome.proposal)
    }
  }
  const updates: BotChatArchiveUpdate[] = [
    ...settled.map((proposal) => proposal.update),
    ...cleanupUpdates
  ]
  const guards = new Map(settled.map((proposal) => [proposal.update, proposal.guard]))
  const outcomes = new Map(settled.map((proposal) => [proposal.update, proposal.outcome]))
  const proposalsByUpdate = new Map(settled.map((proposal) => [proposal.update, proposal]))
  const result: BotTempChatArchiveResult = {
    archived: settled.flatMap((proposal) =>
      proposal.outcome.kind === 'archived' ? [proposal.outcome.rootId] : []
    ),
    restored: settled.flatMap((proposal) =>
      proposal.outcome.kind === 'restored' ? [proposal.outcome.rootId] : []
    )
  }
  if (scanCursor) {
    result.nextCursor = scanCursor
  }
  if (updates.length > 0) {
    const prefiltered: BotChatArchiveUpdate[] = []
    for (const update of updates) {
      const guard = guards.get(update)
      if (!guard || guard()) {
        prefiltered.push(update)
        continue
      }
      const proposal = proposalsByUpdate.get(update)
      if (proposal) {
        rememberRejectedRoot(proposal)
      }
    }
    let applied = new Set<BotChatArchiveUpdate>()
    if (prefiltered.length > 0) {
      const accepted = applied
      let checkedInside = false
      await profileStore.applyBotChatArchives(prefiltered, {
        accept: (update) => {
          checkedInside = true
          const guard = guards.get(update)
          const ok = guard ? guard() : true
          if (ok) {
            accepted.add(update)
            return true
          }
          const proposal = proposalsByUpdate.get(update)
          if (proposal) {
            rememberRejectedRoot(proposal)
          }
          return false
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
    if (outcomes.size > 0) {
      const archivedRoots = new Set(
        [...applied].flatMap((update) => {
          const outcome = outcomes.get(update)
          return outcome?.kind === 'archived' ? [outcome.rootId] : []
        })
      )
      const restoredRoots = new Set(
        [...applied].flatMap((update) => {
          const outcome = outcomes.get(update)
          return outcome?.kind === 'restored' ? [outcome.rootId] : []
        })
      )
      result.archived = result.archived.filter((id) => archivedRoots.has(id))
      result.restored = result.restored.filter((id) => restoredRoots.has(id))
    }
  }
  if (requeueDepth >= MAX_ROOT_RESCANS) {
    return result
  }
  for (const [botId, chatIds] of invalidRoots) {
    const followUp = await reconcileBotTempChatArchivesAtDepth(
      runtime,
      { botIds: [botId], chatIds: [...chatIds] },
      requeueDepth + 1
    )
    result.archived = [...new Set([...result.archived, ...followUp.archived])]
    result.restored = [...new Set([...result.restored, ...followUp.restored])]
    if (result.nextCursor === undefined && followUp.nextCursor !== undefined) {
      result.nextCursor = followUp.nextCursor
    }
  }
  return result
}
