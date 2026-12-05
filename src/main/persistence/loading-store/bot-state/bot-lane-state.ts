import { randomUUID } from 'node:crypto'
import type { Bot } from '../../../../shared/bot-types'
import { botHome, sameBotHome, type BotHomeOf } from '../../../../shared/bots/bot-home-of'
import { botShareUsable } from '../../../../shared/bots/bot-team-shares'
import type { BotLane, BotLaneStore } from '../../../../shared/bots/bot-lanes'

export function emptyBotLanes(): BotLaneStore {
  return { lanes: [], memberships: [] }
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
  return { lanes, memberships }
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
        memberships: canonical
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
