import { randomUUID } from 'node:crypto'
import type { Bot } from '#shared/bot-types'
import { botHome, sameBotHome, type BotHomeOf } from '#shared/bots/chats/bot-home-of'
import { botShareUsable } from '#shared/bots/sharing/bot-team-shares'
import type {
  BotChatArchive,
  BotChatArchiveUpdate,
  BotLane,
  BotLaneStore
} from '#shared/bots/bot-lanes'

export function emptyBotLanes(): BotLaneStore {
  return { lanes: [], memberships: [] }
}

const sameArchive = (a: BotChatArchive, b: BotChatArchive): boolean =>
  a.botId === b.botId &&
  a.chatId === b.chatId &&
  a.archivedAt === b.archivedAt &&
  a.restoredAt === b.restoredAt

function validArchive(value: unknown): BotChatArchive | null {
  if (!value || typeof value !== 'object') {
    return null
  }
  const entry = value as Record<string, unknown>
  if (
    typeof entry.botId !== 'string' ||
    !entry.botId ||
    typeof entry.chatId !== 'string' ||
    !entry.chatId ||
    typeof entry.archivedAt !== 'number' ||
    !Number.isFinite(entry.archivedAt) ||
    entry.archivedAt <= 0 ||
    (entry.restoredAt !== undefined &&
      (typeof entry.restoredAt !== 'number' ||
        !Number.isFinite(entry.restoredAt) ||
        entry.restoredAt <= 0))
  ) {
    return null
  }
  const extra = Object.keys(entry).some(
    (key) => key !== 'botId' && key !== 'chatId' && key !== 'archivedAt' && key !== 'restoredAt'
  )
  if (
    !extra &&
    typeof value === 'object' &&
    'botId' in value &&
    'chatId' in value &&
    'archivedAt' in value &&
    (entry.restoredAt === undefined ? !('restoredAt' in entry) : true)
  ) {
    return value as BotChatArchive
  }
  return {
    botId: entry.botId,
    chatId: entry.chatId,
    archivedAt: entry.archivedAt,
    ...(entry.restoredAt !== undefined ? { restoredAt: entry.restoredAt } : {})
  }
}

/** Drops malformed or duplicate temp-chat archive rows; returns the same array when already clean. */
export function normalizeBotChatArchives(value: unknown): BotChatArchive[] | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!Array.isArray(value)) {
    return undefined
  }
  const byKey = new Map<string, BotChatArchive>()
  let changed = false
  for (const raw of value) {
    const entry = validArchive(raw)
    if (!entry) {
      changed = true
      continue
    }
    const key = `${entry.botId}\0${entry.chatId}`
    const existing = byKey.get(key)
    if (existing) {
      changed = true
      if (entry.archivedAt > existing.archivedAt) {
        byKey.set(key, entry)
      }
      continue
    }
    byKey.set(key, entry)
  }
  if (!changed) {
    return value as BotChatArchive[]
  }
  return [...byKey.values()]
}

export function applyBotChatArchivesToStore(
  state: BotLaneStore,
  updates: readonly BotChatArchiveUpdate[]
): BotLaneStore {
  if (updates.length === 0) {
    return state
  }
  const byKey = new Map(
    (state.archivedChats ?? []).map((entry) => [`${entry.botId}\0${entry.chatId}`, entry])
  )
  let changed = false
  for (const update of updates) {
    const key = `${update.botId}\0${update.chatId}`
    const existing = byKey.get(key)
    if (update.archive === null) {
      if (existing) {
        byKey.delete(key)
        changed = true
      }
      continue
    }
    const archive = validArchive(update.archive)
    if (!archive || archive.botId !== update.botId || archive.chatId !== update.chatId) {
      continue
    }
    if (!existing || !sameArchive(existing, archive)) {
      byKey.set(key, archive)
      changed = true
    }
  }
  if (!changed) {
    return state
  }
  const archivedChats = [...byKey.values()]
  if (archivedChats.length === 0) {
    const { archivedChats: _drop, ...rest } = state
    return rest
  }
  return { ...state, archivedChats }
}

export function assertBotLaneAvailable(state: BotLaneStore, lane: BotLane): void {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(lane.slug)) {
    throw new Error('lane_invalid_slug')
  }
  if (lane.slug === 'home' && lane.state !== 'active') {
    throw new Error('lane_home_reserved')
  }
  if (
    lane.state === 'active' &&
    state.lanes.some(
      (entry) =>
        entry.id !== lane.id &&
        entry.state === 'active' &&
        entry.botId === lane.botId &&
        sameBotHome(entry.homeOf, lane.homeOf) &&
        entry.slug === lane.slug
    )
  ) {
    throw new Error('lane_slug_in_use')
  }
}

export function replaceBotLane(state: BotLaneStore, lane: BotLane): BotLaneStore {
  assertBotLaneAvailable(state, lane)
  const old = state.lanes.find((entry) => entry.id === lane.id)
  if (
    old &&
    (old.botId !== lane.botId ||
      !sameBotHome(old.homeOf, lane.homeOf) ||
      old.createdAt !== lane.createdAt)
  ) {
    throw new Error('lane_identity_immutable')
  }
  if (old && (lane.version !== old.version + 1 || lane.charterRevision < old.charterRevision)) {
    throw new Error('lane_version_conflict')
  }
  const lanes = old
    ? state.lanes.map((entry) => (entry.id === lane.id ? lane : entry))
    : [...state.lanes, lane]
  if (old?.currentChatId === lane.currentChatId) {
    return { ...state, lanes }
  }
  if (
    lane.currentChatId &&
    state.memberships.some(
      (entry) => entry.chatId === lane.currentChatId && entry.laneId !== lane.id
    )
  ) {
    throw new Error('lane_chat_already_assigned')
  }
  const prior = state.memberships.filter((entry) => entry.laneId === lane.id)
  const memberships = state.memberships.map((entry) =>
    entry.laneId === lane.id && entry.status === 'current'
      ? { ...entry, status: 'retired' as const, retiredAt: lane.updatedAt }
      : entry
  )
  if (lane.currentChatId) {
    const historical = memberships.findIndex(
      (entry) => entry.laneId === lane.id && entry.chatId === lane.currentChatId
    )
    if (historical !== -1) {
      const { retiredAt: _retiredAt, ...member } = memberships[historical]!
      memberships[historical] = { ...member, status: 'current' }
    } else {
      memberships.push({
        laneId: lane.id,
        chatId: lane.currentChatId,
        generation: Math.max(0, ...prior.map((entry) => entry.generation)) + 1,
        status: 'current',
        startedAt: lane.updatedAt
      })
    }
  }
  return state.archivedChats
    ? { lanes, memberships, archivedChats: state.archivedChats }
    : { lanes, memberships }
}

export function projectBotHomeLanes(
  state: BotLaneStore,
  bots: readonly Bot[],
  now = Date.now(),
  rootOf: (id: string) => string = (id) => id
): BotLaneStore {
  const canonical = state.memberships.map((entry) => ({ ...entry, chatId: rootOf(entry.chatId) }))
  const changed = canonical.some(
    (entry, index) => entry.chatId !== state.memberships[index]!.chatId
  )
  let next = changed
    ? {
        lanes: state.lanes.map((lane) => ({
          ...lane,
          currentChatId: lane.currentChatId ? rootOf(lane.currentChatId) : null
        })),
        memberships: canonical,
        ...(state.archivedChats ? { archivedChats: state.archivedChats } : {})
      }
    : state
  for (const bot of bots) {
    if (bot.shareViewer) {
      continue
    }
    const homes: BotHomeOf[] = [
      'owner',
      ...(bot.shares ?? []).flatMap((share) =>
        share.kind === 'account' && botShareUsable(share) ? [{ accountId: share.accountId }] : []
      )
    ]
    for (const homeOf of homes) {
      const old = next.lanes.find(
        (lane) => lane.botId === bot.id && lane.slug === 'home' && sameBotHome(lane.homeOf, homeOf)
      )
      const homeChat = botHome(bot, homeOf)
      const currentChatId = homeChat ? rootOf(homeChat) : null
      if (old?.currentChatId === currentChatId) {
        continue
      }
      next = replaceBotLane(
        next,
        old
          ? { ...old, currentChatId, version: old.version + 1, updatedAt: now }
          : {
              id: randomUUID(),
              botId: bot.id,
              homeOf,
              slug: 'home',
              name: 'Home',
              purpose: 'Home conversation',
              charterRevision: 1,
              currentChatId,
              state: 'active',
              sortOrder: 0,
              version: 1,
              createdAt: now,
              updatedAt: now
            }
      )
    }
  }
  return next
}
