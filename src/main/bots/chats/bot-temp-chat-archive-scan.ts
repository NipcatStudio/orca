// Reads a bot's home chats and the work that can block archiving one temp chat.
import type { AgentSessionConversationView } from '#shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import {
  isOrcaSessionId,
  type OrcaSessionId
} from '#shared/agent-session/identity/orca-session-address'
import type { Automation } from '#shared/automations/automation-definition'
import type { Bot } from '#shared/bot-types'
import type { BotLaneStore } from '#shared/bots/bot-lanes'
import { parseBotTempChatItemReference } from '#shared/bots/bot-temp-chat-archive'
import { botHomeOfSession } from '#shared/bots/chats/bot-home-of'
import { isBotGroupMemberSession } from '#shared/bots/groups/bot-group'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import {
  journalSqlReads,
  personSentAfter
} from '../../native-chat/agent-session-journal/journal-sql-reads'
import { readStructuredAgentSessionDetachedJobs } from '../../native-chat/agent-session-wire/termination/structured-agent-session-detached-jobs'
import type { StructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { createChatOrcaSessionIdResolver } from '../../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import {
  clearedInto,
  resolveLineageRunningSession,
  type AgentSessionRecordReader,
  type IndexedAgentSessionRecordReader
} from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { sessionTabPlaceCheck } from '../../runtime/orchestration/mailbox/routing/structured-session-mail-address'
import { resolveStructuredWorkerIdentityForSession } from '../../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-authority'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { isBotBackgroundRun } from '../automations/bot-background-run-records'
import { botChatRecordRow } from '../../runtime/rpc/methods/bots/chats/chat-list'
import { isBotOwnChat } from './bot-own-chat'
import { hasQueuedRecoverableSubmission } from './bot-finished-chat-eligibility'
import { hostChatIsIdle } from '../bot-lane-idle-guard'
import type { BotItemsRemote } from '../items/bot-items-ops'
import { sideChatBoundAutomations } from '../runs/bot-side-chat-active-runs'
import { botChatInUseSince, isThreadLinkedChat } from './bot-finished-chat-close'
import { chatPersonOf } from '../team-share/chat-tab-person'

export type TempChatCandidate = {
  bot: Bot
  rootId: string
  sessionId: OrcaSessionId
  chatIds: string[]
  record: AgentSessionConversationView
  automationIds: string[]
  /** A removed automation's old run: its title names the item and review it followed. */
  reference: { itemNumber: number; urlToken: string } | null
  excluded: boolean
}

type AutomationRunsById = ReadonlyMap<string, readonly { chatSessionId?: string | null }[]>

export function automationIdsByChat(
  runtime: OrcaRuntimeService,
  bot: Bot,
  conversationRoot: (sessionId: string) => string
): Map<string, Set<string>> {
  const byChat = new Map<string, Set<string>>()
  const add = (chatId: string | null | undefined, automationId: string): void => {
    if (!chatId) {
      return
    }
    for (const id of new Set([chatId, conversationRoot(chatId)])) {
      const ids = byChat.get(id) ?? new Set<string>()
      ids.add(automationId)
      byChat.set(id, ids)
    }
  }
  let automations: Automation[] = []
  try {
    automations = (runtime.parts?.commands?.automations?.list() ?? []).filter(
      (entry) => entry.bot?.botId === bot.id
    )
  } catch {
    return byChat
  }
  if (automations.length === 0) {
    return byChat
  }
  let runsById: AutomationRunsById = new Map()
  try {
    runsById =
      runtime.parts?.commands?.automations?.listRunsByAutomation(
        automations.map((entry) => entry.id)
      ) ?? new Map()
  } catch {
    runsById = new Map()
  }
  for (const automation of automations) {
    add(automation.bot?.chat?.sessionId, automation.id)
    for (const run of runsById.get(automation.id) ?? []) {
      add(run.chatSessionId, automation.id)
    }
  }
  return byChat
}

function botLaneChatRoots(
  laneState: BotLaneStore | undefined,
  botId: string,
  conversationRoot: (sessionId: string) => string
): Set<string> {
  const roots = new Set<string>()
  const add = (chatId: string | null | undefined): void => {
    if (!chatId) {
      return
    }
    roots.add(chatId)
    roots.add(conversationRoot(chatId))
  }
  for (const lane of laneState?.lanes ?? []) {
    if (lane.botId !== botId) {
      continue
    }
    add(lane.currentChatId)
    for (const member of laneState?.memberships ?? []) {
      if (member.laneId === lane.id) {
        add(member.chatId)
      }
    }
  }
  return roots
}

export async function chatUsedSince(
  host: StructuredAgentSessionHost,
  store: AgentSessionRecordReader,
  record: AgentSessionConversationView,
  sessionId: OrcaSessionId,
  since: number
): Promise<boolean | null> {
  if ((record.reopenedAt ?? 0) > since) {
    return true
  }
  const live = resolveLineageRunningSession(store, sessionId)
  if (live.kind === 'here' && (live.record.reopenedAt ?? 0) > since) {
    return true
  }
  try {
    return await personSentAfter(
      journalSqlReads(host.deps.journalDatabase.readers, sessionId),
      since
    )
  } catch {
    return null
  }
}

type ArchiveBlockInput = {
  runtime: OrcaRuntimeService
  itemsStore: BotItemsRemote
  host: StructuredAgentSessionHost
  bot: Bot
  store: AgentSessionRecordReader
  candidate: TempChatCandidate
  closedAt: number
  rootOf: (id: string) => string
}

export function hostChatArchiveWorkBlocked(
  host: StructuredAgentSessionHost,
  sessionId: string
): boolean {
  try {
    if (!hostChatIsIdle(host, sessionId)) {
      return true
    }
    const status = host.readStatusSummary(sessionId)
    return (
      status?.status === 'working' ||
      status?.status === 'attention' ||
      status?.awaitsAnswer === true ||
      Boolean(status?.usageLimitContinue)
    )
  } catch {
    return true
  }
}

export function tempChatHasEnabledAutomation(
  runtime: OrcaRuntimeService,
  botId: string,
  matchIds: ReadonlySet<string>
): boolean {
  const automations = runtime.parts?.commands?.automations?.list() ?? []
  return sideChatBoundAutomations(automations, botId, matchIds).some((entry) => entry.enabled)
}

export async function tempChatArchiveBlocked(input: ArchiveBlockInput): Promise<boolean> {
  const { runtime, itemsStore, host, bot, store, candidate, closedAt, rootOf } = input
  const { sessionId, chatIds } = candidate
  if (hostChatArchiveWorkBlocked(host, sessionId)) {
    return true
  }
  if (typeof host.currentWork === 'function') {
    try {
      const work = await host.currentWork(sessionId)
      if (work?.working() || work?.hasActionablePrompt()) {
        return true
      }
    } catch {
      return true
    }
  }
  if (sessionTabPlaceCheck(store)(sessionId) === 'tab') {
    return true
  }
  if (host.reads.subscriberCount(sessionId) > 0) {
    return true
  }
  const tabPeople = runtime.parts?.chats?.chatTabPeople?.(sessionId)
  if (tabPeople?.some((person) => person !== 'owner')) {
    return true
  }
  if (await botChatInUseSince(host, store, sessionId, closedAt)) {
    return true
  }
  if (await hasQueuedRecoverableSubmission(host, sessionId)) {
    return true
  }
  if ((await readStructuredAgentSessionDetachedJobs(host.deps, sessionId)) !== 'none') {
    return true
  }
  const matchIds = new Set<string>([...chatIds, candidate.rootId, sessionId])
  if (
    isThreadLinkedChat(runtime, [...matchIds]) ||
    tempChatHasEnabledAutomation(runtime, bot.id, matchIds)
  ) {
    return true
  }
  const db = runtime.parts.orchestration.getExistingOrchestrationDb()
  if (!db || typeof db.laneWorkRevision !== 'number') {
    return true
  }
  const sessionIds = new Set([...matchIds].filter(isOrcaSessionId))
  for (const id of await itemsStore.archiveCoordinators(db.dbPath)) {
    if (matchIds.has(rootOf(id))) {
      sessionIds.add(id)
    }
  }
  return (await itemsStore.archiveHasDebt(db.dbPath, [...sessionIds], [...matchIds])) !== false
}

export type TempChatScanContext = {
  runtime: OrcaRuntimeService
  bot: Bot
  records: IndexedAgentSessionRecordReader
  workspaceKey: string
  conversationRoot: (sessionId: string) => string
  laneRoots: Set<string>
  bots: readonly Bot[]
  db: ReturnType<OrcaRuntimeService['parts']['orchestration']['getExistingOrchestrationDb']> | null
  automationIds: Map<string, Set<string>>
}

export type TempChatCandidateScan = {
  candidates: TempChatCandidate[]
  /** Record offset after the last examined record; equals the workspace record count when exhausted. */
  nextRecordOffset: number
  exhausted: boolean
  recordsScanned: number
}

export function createTempChatScanContext(
  runtime: OrcaRuntimeService,
  bot: Bot,
  records: IndexedAgentSessionRecordReader,
  laneState: BotLaneStore | undefined,
  automationIds: Map<string, Set<string>>
): TempChatScanContext {
  const conversationRoot = createChatOrcaSessionIdResolver(records)
  let db: ReturnType<
    OrcaRuntimeService['parts']['orchestration']['getExistingOrchestrationDb']
  > | null
  try {
    db = runtime.parts.orchestration.getExistingOrchestrationDb()
  } catch {
    db = null
  }
  return {
    runtime,
    bot,
    records,
    workspaceKey: folderWorkspaceKey(bot.folderWorkspaceId),
    conversationRoot,
    laneRoots: botLaneChatRoots(laneState, bot.id, conversationRoot),
    bots: runtime.parts.bots.records.list(),
    db,
    automationIds
  }
}

function tempChatCandidateForRoot(
  context: TempChatScanContext,
  rootId: string,
  extraIds: readonly string[]
): TempChatCandidate | null {
  const { runtime, bot, records, workspaceKey, conversationRoot, laneRoots, bots, db } = context
  const running = resolveLineageRunningSession(records, rootId)
  if (running.kind !== 'here' || !isOrcaSessionId(running.sessionId)) {
    return null
  }
  const record = running.record
  if (clearedInto(record) !== null || record.location.workspaceId !== workspaceKey) {
    return null
  }
  const sessionId = running.sessionId
  if (
    !isOrcaSessionId(sessionId) ||
    botChatRecordRow(record, (id) => id, new Map()) === null ||
    (db && !isBotOwnChat(record, db, records))
  ) {
    return null
  }
  if (
    isBotGroupMemberSession(sessionId) ||
    isBotGroupMemberSession(rootId) ||
    isBotBackgroundRun(runtime.parts.bots.lookAround, record)
  ) {
    return null
  }
  let worker = false
  try {
    worker = Boolean(resolveStructuredWorkerIdentityForSession(sessionId, db))
  } catch {
    worker = true
  }
  if (worker) {
    return null
  }
  const chatIds = [...new Set([...extraIds, ...running.lineage, rootId, sessionId])]
  const ids = [...new Set([...chatIds, rootId, sessionId])]
  const laneOwned = ids.some((id) => laneRoots.has(id) || laneRoots.has(conversationRoot(id)))
  const home = botHomeOfSession(bot, rootId, conversationRoot) !== null
  let nonOwner = false
  try {
    const person = chatPersonOf(runtime, bots, sessionId)
    nonOwner = person.starter !== 'owner' || person.tab !== 'owner'
  } catch {
    nonOwner = true
  }
  const linkedAutomations = new Set<string>()
  for (const id of ids) {
    for (const automationId of context.automationIds.get(id) ?? []) {
      linkedAutomations.add(automationId)
    }
    for (const automationId of context.automationIds.get(conversationRoot(id)) ?? []) {
      linkedAutomations.add(automationId)
    }
  }
  const automationList = [...linkedAutomations]
  return {
    bot,
    rootId,
    sessionId,
    chatIds: ids,
    record,
    automationIds: automationList,
    reference: parseBotTempChatItemReference(record.conversationName ?? ''),
    excluded: home || laneOwned || nonOwner || isThreadLinkedChat(runtime, ids)
  }
}

/** Merges the automation recorded when each root started, which outlives its run in history. */
function mergeRecordedAutomationIds(context: TempChatScanContext, roots: readonly string[]): void {
  if (!context.db || roots.length === 0) {
    return
  }
  try {
    const recorded = context.db.botConversationActsFor.listBotConversationActsFor(roots)
    for (const [root, record] of recorded) {
      if (!record.automationId) {
        continue
      }
      const ids = context.automationIds.get(root) ?? new Set<string>()
      ids.add(record.automationId)
      context.automationIds.set(root, ids)
    }
  } catch {
    // A missing acts-for read leaves run/link history as the only automation evidence.
  }
}

/** Resolves only the chats a trigger names, without listing or scanning any other conversation. */
export function collectTempChatCandidatesForChat(
  context: TempChatScanContext,
  chatIds: readonly string[]
): TempChatCandidate[] {
  const roots = new Map<string, string[]>()
  for (const raw of chatIds) {
    const root = context.conversationRoot(raw)
    if (!isOrcaSessionId(root)) {
      continue
    }
    const ids = roots.get(root) ?? []
    ids.push(raw)
    roots.set(root, ids)
  }
  mergeRecordedAutomationIds(context, [...roots.keys()])
  return [...roots].flatMap(([root, ids]) => {
    const candidate = tempChatCandidateForRoot(context, root, ids)
    return candidate ? [candidate] : []
  })
}

/** Streams one workspace's records from an offset, stopping at the candidate or record budget. */
export function scanTempChatCandidates(
  context: TempChatScanContext,
  options: {
    startRecordOffset?: number
    maxCandidates?: number
    maxRecords?: number
  } = {}
): TempChatCandidateScan {
  const ids = context.records.listRecordIdsInWorkspace(context.workspaceKey)
  const start = Math.min(ids.length, Math.max(0, Math.floor(options.startRecordOffset ?? 0)))
  const maxCandidates = Math.max(0, Math.floor(options.maxCandidates ?? Infinity))
  const maxRecords = Math.max(0, Math.floor(options.maxRecords ?? Infinity))
  const seenRoots = new Set<string>()
  const candidates: TempChatCandidate[] = []
  let index = start
  let recordsScanned = 0
  while (index < ids.length && candidates.length < maxCandidates && recordsScanned < maxRecords) {
    const chunkStart = index
    const chunkStartScanned = recordsScanned
    const entries: { rootId: string; extraIds: string[]; endOffset: number }[] = []
    while (index < ids.length && recordsScanned < maxRecords && entries.length < 100) {
      const record = context.records.getRecord(ids[index]!)
      index += 1
      recordsScanned += 1
      if (
        !record ||
        record.location.workspaceId !== context.workspaceKey ||
        !isOrcaSessionId(record.sessionId) ||
        clearedInto(record) !== null
      ) {
        continue
      }
      const root = context.conversationRoot(record.sessionId)
      if (!isOrcaSessionId(root) || seenRoots.has(root)) {
        continue
      }
      seenRoots.add(root)
      entries.push({ rootId: root, extraIds: [record.sessionId], endOffset: index })
    }
    if (entries.length === 0) {
      continue
    }
    mergeRecordedAutomationIds(
      context,
      entries.map((entry) => entry.rootId)
    )
    for (const entry of entries) {
      const candidate = tempChatCandidateForRoot(context, entry.rootId, entry.extraIds)
      if (!candidate) {
        continue
      }
      candidates.push(candidate)
      if (candidates.length >= maxCandidates) {
        index = entry.endOffset
        recordsScanned = chunkStartScanned + (entry.endOffset - chunkStart)
        break
      }
    }
  }
  return {
    candidates,
    nextRecordOffset: index,
    exhausted: index >= ids.length,
    recordsScanned
  }
}
