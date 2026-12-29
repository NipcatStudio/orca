import type { BotChatTreeChat, BotChatTreeWorker } from './chat-tree/bot-chat-tree'
import { botItemsByDispatch } from './bot-item-groups'
import type { BotItem } from './items/bot-items'
import type { BotLaneView } from './bot-lanes'

export type BotLaneOpenStatus = 'needs_you' | 'working' | 'waiting' | 'planned'

export type BotLaneSessionMatch = {
  lane: BotLaneView
  status: 'current' | 'retired'
}

export type RetiredLaneChat = {
  chat: BotChatTreeChat
  lane: BotLaneView
}

export type BotLaneChatPartition = {
  activeLanes: BotLaneView[]
  chatByLaneId: Map<string, BotChatTreeChat>
  retiredChats: RetiredLaneChat[]
  ephemeralChats: BotChatTreeChat[]
  /** Temp chats soft-archived after their items closed; kept out of the active temp list. */
  archivedChats: BotChatTreeChat[]
}

export type BotLaneWorkersSummary = {
  running: BotChatTreeWorker[]
  finished: BotChatTreeWorker[]
  activeWorkerCount: number
  needsYouWorkerCount: number
  failedWorkerCount: number
  hasAlert: boolean
}

export type BotLaneItemStatusSummary = {
  priorityStatus: BotLaneOpenStatus | null
  openCount: number
  needsYouCount: number
  counts: Record<BotLaneOpenStatus, number>
}

const OPEN_PRIORITY: readonly BotLaneOpenStatus[] = ['needs_you', 'working', 'waiting', 'planned']

/** Active lanes with `home` pinned first, then ordered by `sortOrder` and `createdAt`. */
export function sortPinnedBotLanes(lanes: readonly BotLaneView[]): BotLaneView[] {
  return lanes
    .filter((lane) => lane.state === 'active')
    .toSorted((a, b) => {
      if (a.slug === 'home' && b.slug !== 'home') {
        return -1
      }
      if (b.slug === 'home' && a.slug !== 'home') {
        return 1
      }
      return a.sortOrder - b.sortOrder || a.createdAt - b.createdAt
    })
}

function chatMatchesLaneCurrent(chat: BotChatTreeChat, lane: BotLaneView): boolean {
  if (
    chat.chatId === lane.currentChatId ||
    (lane.currentSessionId !== null &&
      (chat.chatId === lane.currentSessionId || chat.liveSessionId === lane.currentSessionId))
  ) {
    return true
  }
  return (
    lane.slug === 'home' &&
    chat.origin === 'home' &&
    !chat.closed &&
    !chat.homeOf &&
    (!lane.currentChatId || chat.chatId === lane.currentChatId)
  )
}

/** Resolves which lane (and generation status) owns a session or chat root; null for ephemeral chats. */
export function resolveSessionBotLane(
  lanes: readonly BotLaneView[],
  sessionId: string,
  chatRootId?: string | null
): BotLaneSessionMatch | null {
  const candidates = chatRootId && chatRootId !== sessionId ? [sessionId, chatRootId] : [sessionId]
  for (const lane of lanes) {
    if (
      candidates.some(
        (id) =>
          id === lane.currentSessionId || (lane.currentChatId !== null && id === lane.currentChatId)
      )
    ) {
      return { lane, status: lane.state === 'active' ? 'current' : 'retired' }
    }
  }
  for (const lane of lanes) {
    const member = lane.memberships?.find((entry) => candidates.includes(entry.chatId))
    if (member) {
      return {
        lane,
        status: member.status === 'current' && lane.state === 'active' ? 'current' : 'retired'
      }
    }
  }
  return null
}

/** Splits a bot's chats into active lanes, retired lane history, and unaffiliated ephemeral chats. */
export function partitionBotChatsByLanes(
  chats: readonly BotChatTreeChat[],
  lanes: readonly BotLaneView[]
): BotLaneChatPartition {
  const activeLanes = sortPinnedBotLanes(lanes)
  const chatByLaneId = new Map<string, BotChatTreeChat>()
  const retiredChats: RetiredLaneChat[] = []
  const ephemeralChats: BotChatTreeChat[] = []
  const archivedChats: BotChatTreeChat[] = []
  const addEphemeral = (chat: BotChatTreeChat): void => {
    ;(chat.archived ? archivedChats : ephemeralChats).push(chat)
  }
  if (lanes.length === 0) {
    for (const chat of chats) {
      addEphemeral(chat)
    }
    return { activeLanes, chatByLaneId, retiredChats, ephemeralChats, archivedChats }
  }

  for (const chat of chats) {
    const currentActive = activeLanes.find((lane) => chatMatchesLaneCurrent(chat, lane))
    if (currentActive) {
      if (!chatByLaneId.has(currentActive.id)) {
        chatByLaneId.set(currentActive.id, chat)
      }
      continue
    }
    const match = resolveSessionBotLane(lanes, chat.liveSessionId ?? chat.chatId, chat.chatId)
    if (match) {
      if (match.status === 'current' && match.lane.state === 'active') {
        if (!chatByLaneId.has(match.lane.id)) {
          chatByLaneId.set(match.lane.id, chat)
        }
      } else {
        retiredChats.push({ chat, lane: match.lane })
      }
      continue
    }
    addEphemeral(chat)
  }
  return { activeLanes, chatByLaneId, retiredChats, ephemeralChats, archivedChats }
}

/** Workers belonging to `lane`: its current chat's workers plus any worker linked via Dispatch to an item in `lane`. */
export function laneWorkersByAffiliation(
  lane: BotLaneView,
  chats: readonly BotChatTreeChat[],
  items: readonly BotItem[]
): BotLaneWorkersSummary {
  const byDispatch = botItemsByDispatch(items)
  const runningMap = new Map<string, BotChatTreeWorker>()
  const finishedMap = new Map<string, BotChatTreeWorker>()

  const addWorker = (worker: BotChatTreeWorker, isRunning: boolean): void => {
    const key = worker.dispatchId ?? worker.key
    if (isRunning) {
      finishedMap.delete(key)
      if (!runningMap.has(key)) {
        runningMap.set(key, worker)
      }
      return
    }
    if (!runningMap.has(key) && !finishedMap.has(key)) {
      finishedMap.set(key, worker)
    }
  }

  for (const chat of chats) {
    const isLaneCurrentChat = chatMatchesLaneCurrent(chat, lane)
    const belongs = (worker: BotChatTreeWorker): boolean => {
      const linkedLaneId = worker.dispatchId
        ? byDispatch.get(worker.dispatchId)?.lane?.id
        : undefined
      return linkedLaneId ? linkedLaneId === lane.id : isLaneCurrentChat
    }
    for (const worker of chat.running) {
      if (belongs(worker)) {
        addWorker(worker, true)
      }
    }
    for (const worker of chat.finished) {
      if (belongs(worker)) {
        addWorker(worker, false)
      }
    }
  }

  const running = [...runningMap.values()].toSorted(
    (a, b) =>
      Number(b.state === 'needs-you') - Number(a.state === 'needs-you') || b.startedAt - a.startedAt
  )
  const finished = [...finishedMap.values()].toSorted(
    (a, b) => (b.settledAt ?? b.startedAt) - (a.settledAt ?? a.startedAt)
  )
  const activeWorkerCount = chats.length > 0 ? running.length : (lane.activeWorkerCount ?? 0)
  const needsYouWorkerCount = running.filter((worker) => worker.state === 'needs-you').length
  const failedWorkerCount =
    running.filter((worker) => worker.state === 'failed').length +
    finished.filter((worker) => worker.state === 'failed').length
  return {
    running,
    finished,
    activeWorkerCount,
    needsYouWorkerCount,
    failedWorkerCount,
    hasAlert: needsYouWorkerCount > 0 || failedWorkerCount > 0
  }
}

/** Aggregates a lane's open items using `ItemStatusPill` priority (`needs_you > working > waiting > planned`). */
export function summarizeLaneItemStatus(
  items: readonly BotItem[] | null | undefined,
  lane: BotLaneView
): BotLaneItemStatusSummary {
  const counts: Record<BotLaneOpenStatus, number> = {
    needs_you: 0,
    working: 0,
    waiting: 0,
    planned: 0
  }
  if (items && items.length > 0) {
    for (const item of items) {
      if (item.lane?.id !== lane.id) {
        continue
      }
      if (
        item.status === 'needs_you' ||
        item.status === 'working' ||
        item.status === 'waiting' ||
        item.status === 'planned'
      ) {
        counts[item.status] += 1
      }
    }
  } else if (lane.itemCounts) {
    for (const status of OPEN_PRIORITY) {
      counts[status] = lane.itemCounts[status] ?? 0
    }
  } else if ((lane.openItemCount ?? 0) > 0) {
    counts.working = lane.openItemCount ?? 0
  }

  const openCount = counts.needs_you + counts.working + counts.waiting + counts.planned
  const priorityStatus = OPEN_PRIORITY.find((status) => counts[status] > 0) ?? null
  return {
    priorityStatus,
    openCount,
    needsYouCount: counts.needs_you,
    counts
  }
}

/** Suggests a valid kebab-case lane slug (never `'home'`), falling back safely on non-ASCII titles. */
export function suggestBotLaneSlug(name: string, fallbackSeed = 'custom'): string {
  const normalized = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 60)
    .replace(/-+$/g, '')
  if (normalized && normalized !== 'home') {
    return normalized
  }
  const suffix = fallbackSeed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 8)
  return `lane-${suffix || 'custom'}`
}
