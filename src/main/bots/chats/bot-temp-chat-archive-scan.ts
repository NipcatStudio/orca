// Reads a bot's home chats and the work that can block archiving one temp chat.
import type { AgentSessionConversationView } from '../../../shared/agent-session/lifecycle/leases/agent-session-conversation-view'
import {
  isOrcaSessionId,
  type OrcaSessionId
} from '../../../shared/agent-session/identity/orca-session-address'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { Bot } from '../../../shared/bot-types'
import type { BotLaneStore } from '../../../shared/bots/bot-lanes'
import { parseBotTempChatItemReference } from '../../../shared/bots/bot-temp-chat-archive'
import { botHomeOfSession } from '../../../shared/bots/chats/bot-home-of'
import { isBotGroupMemberSession } from '../../../shared/bots/groups/bot-group'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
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
  type AgentSessionRecordReader
} from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { sessionTabPlaceCheck } from '../../runtime/orchestration/mailbox/routing/structured-session-mail-address'
import { resolveStructuredWorkerIdentityForSession } from '../../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-authority'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { isBotBackgroundRun } from '../automations/bot-background-run-records'
import { botChatRecordRow } from '../../runtime/rpc/methods/bots/chats/chat-list'
import { isBotOwnChat } from './bot-own-chat'
import { hasQueuedRecoverableSubmission } from './bot-finished-chat-eligibility'
import { hasActiveLaneOrchestrationDebtSync, hostChatIsIdle } from '../bot-lane-idle-guard'
import {
  isThreadLinkedChat,
  sideChatOwesNothingSync,
  taskChatInUse
} from './bot-finished-chat-close'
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
    automations = (runtime.listAutomations?.() ?? []).filter((entry) => entry.bot?.botId === bot.id)
  } catch {
    return byChat
  }
  if (automations.length === 0) {
    return byChat
  }
  let runsById: AutomationRunsById = new Map()
  try {
    runsById =
      runtime.listAutomationRunsByAutomation?.(automations.map((entry) => entry.id)) ?? new Map()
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
  host: StructuredAgentSessionHost
  bot: Bot
  store: AgentSessionRecordReader
  candidate: TempChatCandidate
  closedAt: number
  rootOf: (id: string) => string
}

export async function tempChatArchiveBlocked(input: ArchiveBlockInput): Promise<boolean> {
  const { runtime, host, bot, store, candidate, closedAt, rootOf } = input
  const { sessionId, chatIds } = candidate
  if (!hostChatIsIdle(host, sessionId)) {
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
  const status = host.readStatusSummary(sessionId)
  if (status?.status === 'attention' || status?.awaitsAnswer || status?.usageLimitContinue) {
    return true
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
  if (await taskChatInUse(host, store, sessionId, closedAt)) {
    return true
  }
  if (await hasQueuedRecoverableSubmission(host, sessionId)) {
    return true
  }
  if ((await readStructuredAgentSessionDetachedJobs(host.deps, sessionId)) !== 'none') {
    return true
  }
  const fromIds = [...new Set([candidate.rootId, sessionId, ...chatIds].filter(isOrcaSessionId))]
  const matchIds = new Set<string>([...chatIds, candidate.rootId, sessionId])
  if (isThreadLinkedChat(runtime, [...new Set([...fromIds, ...matchIds])])) {
    return true
  }
  if (!sideChatOwesNothingSync(runtime, bot.id, fromIds, matchIds)) {
    return true
  }
  let db: ReturnType<OrcaRuntimeService['getExistingOrchestrationDb']>
  try {
    db = runtime.getExistingOrchestrationDb()
  } catch {
    db = null
  }
  if (!db) {
    return true
  }
  return hasActiveLaneOrchestrationDebtSync(db, matchIds, fromIds, rootOf)
}

export function collectTempChatCandidates(
  runtime: OrcaRuntimeService,
  bot: Bot,
  records: AgentSessionRecordReader,
  laneState: BotLaneStore | undefined,
  automationIds: Map<string, Set<string>>,
  cachedRecordRows?: readonly AgentSessionConversationView[]
): TempChatCandidate[] {
  const workspaceKey = folderWorkspaceKey(bot.folderWorkspaceId)
  const conversationRoot = createChatOrcaSessionIdResolver(records)
  const laneRoots = botLaneChatRoots(laneState, bot.id, conversationRoot)
  const grouped = new Map<string, string[]>()
  const recordRows = cachedRecordRows ?? records.listRecords()
  for (const record of recordRows) {
    if (record.location.workspaceId !== workspaceKey || !isOrcaSessionId(record.sessionId)) {
      continue
    }
    const root = conversationRoot(record.sessionId)
    if (!isOrcaSessionId(root)) {
      continue
    }
    const ids = grouped.get(root) ?? []
    ids.push(record.sessionId)
    grouped.set(root, ids)
  }
  let db: ReturnType<OrcaRuntimeService['getExistingOrchestrationDb']>
  try {
    db = runtime.getExistingOrchestrationDb()
  } catch {
    db = null
  }
  const bots = runtime.bots.list()
  const candidates: TempChatCandidate[] = []
  for (const [rootId, groupIds] of grouped) {
    const running = resolveLineageRunningSession(records, rootId)
    if (running.kind !== 'here' || !isOrcaSessionId(running.sessionId)) {
      continue
    }
    const record = running.record
    if (clearedInto(record) !== null || record.location.workspaceId !== workspaceKey) {
      continue
    }
    const sessionId = running.sessionId
    if (
      !isOrcaSessionId(sessionId) ||
      botChatRecordRow(record, (id) => id, new Map()) === null ||
      (db && !isBotOwnChat(record, db, records))
    ) {
      continue
    }
    if (
      isBotGroupMemberSession(sessionId) ||
      isBotGroupMemberSession(rootId) ||
      isBotBackgroundRun(runtime.lookAround, record)
    ) {
      continue
    }
    let worker = false
    try {
      worker = Boolean(resolveStructuredWorkerIdentityForSession(sessionId, db))
    } catch {
      worker = true
    }
    if (worker) {
      continue
    }
    const chatIds = [...new Set([...groupIds, ...running.lineage, rootId, sessionId])]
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
      for (const automationId of automationIds.get(id) ?? []) {
        linkedAutomations.add(automationId)
      }
      for (const automationId of automationIds.get(conversationRoot(id)) ?? []) {
        linkedAutomations.add(automationId)
      }
    }
    const automationList = [...linkedAutomations]
    candidates.push({
      bot,
      rootId,
      sessionId,
      chatIds: ids,
      record,
      automationIds: automationList,
      reference:
        automationList.length === 0
          ? parseBotTempChatItemReference(record.conversationName ?? '')
          : null,
      excluded: home || laneOwned || nonOwner || isThreadLinkedChat(runtime, ids)
    })
  }
  return candidates
}
