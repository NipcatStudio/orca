import { botItemStaleDays } from '#shared/bots/bot-item-groups'
import type { BotLaneStore } from '#shared/bots/bot-lanes'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { createChatOrcaSessionIdResolver } from '../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import type { BotActiveWorkSection } from './chats/bot-active-work'
import {
  createBotActiveWorkReader,
  readBotActiveWork,
  type BotActiveWorkScope,
  type BotActiveWorkTurn
} from './work/bot-active-work-read'
import { botItemListScope } from './items/bot-item-access'
import type { NipcatFocusSnapshot } from './nipcat-bot-focus-policy'

export type NipcatActiveWorkLane =
  | { kind: 'global' }
  | { kind: 'topic'; laneId: string; chatRoots: readonly string[] }
  | { kind: 'unavailable' }

type RuntimeTopicReaderEntry = {
  epoch: number
  reader: ReturnType<typeof createBotActiveWorkReader>
}

const topicReaders = new WeakMap<OrcaRuntimeService, RuntimeTopicReaderEntry>()

function getTopicReader(
  runtime: OrcaRuntimeService,
  epoch: number
): ReturnType<typeof createBotActiveWorkReader> {
  const existing = topicReaders.get(runtime)
  if (existing && existing.epoch === epoch) {
    return existing.reader
  }
  const reader = createBotActiveWorkReader()
  topicReaders.set(runtime, { epoch, reader })
  return reader
}

/** Resolves whether a session reads global active work or a verified single-bot Topic Lane scope. */
export function resolveNipcatActiveWorkLane(
  runtime: OrcaRuntimeService,
  botId: string,
  sessionId?: string
): NipcatActiveWorkLane {
  if (!sessionId) {
    return { kind: 'global' }
  }
  let laneStore: BotLaneStore | undefined
  try {
    laneStore = runtime.parts.host.requireStore?.()?.getBotLanes?.()
  } catch {
    return { kind: 'unavailable' }
  }
  if (!laneStore) {
    return { kind: 'global' }
  }
  const resolveRoot = createChatOrcaSessionIdResolver()
  const root = resolveRoot(sessionId)
  const member = laneStore.memberships.find((entry) => resolveRoot(entry.chatId) === root)
  if (!member) {
    return { kind: 'global' }
  }
  const lane = laneStore.lanes.find((entry) => entry.id === member.laneId)
  if (!lane || lane.botId !== botId) {
    return { kind: 'unavailable' }
  }
  if (lane.slug === 'home') {
    return { kind: 'global' }
  }
  const roots = new Set<string>([root])
  for (const entry of laneStore.memberships) {
    if (entry.laneId === lane.id) {
      roots.add(resolveRoot(entry.chatId))
    }
  }
  return {
    kind: 'topic',
    laneId: lane.id,
    chatRoots: [...roots].toSorted()
  }
}

/** Dispatches active work reads: OFF or Home uses native readBotActiveWork; ON Topic reuses createBotActiveWorkReader with lane scope. */
export function readNipcatActiveWork(
  runtime: OrcaRuntimeService,
  botId: string,
  scope: BotActiveWorkScope,
  turn: BotActiveWorkTurn,
  sessionId: string | undefined,
  policy: NipcatFocusSnapshot
): Promise<BotActiveWorkSection> {
  if (!policy.enabled || !sessionId) {
    return readBotActiveWork(runtime, botId, scope, turn)
  }
  const lane = resolveNipcatActiveWorkLane(runtime, botId, sessionId)
  if (lane.kind === 'global') {
    return readBotActiveWork(runtime, botId, scope, turn)
  }
  if (lane.kind === 'unavailable') {
    return Promise.reject(new Error(`Topic lane scope unavailable for ${botId}:${sessionId}`))
  }
  const reader = getTopicReader(runtime, policy.epoch)
  const people = botItemListScope(scope.items)
  const bot = runtime.parts.bots.records?.list().find((entry) => entry.id === botId)
  const staleDays = botItemStaleDays(bot?.itemsStale)
  const cacheKey = JSON.stringify([
    botId,
    scope.items.kind === 'everyone' ? '*' : scope.items.accounts,
    scope.workers,
    lane.laneId,
    lane.chatRoots,
    staleDays ?? 'never',
    turn.agent ?? null,
    turn.cliCommand ?? null,
    policy.epoch
  ])
  const chatRootSet = new Set(lane.chatRoots)
  return reader(cacheKey, {
    items: (status, limit, cursor, options) =>
      runtime.parts.bots.botItems.store().list({
        botId,
        statuses: [status],
        ...people,
        laneId: lane.laneId,
        limit,
        ...(cursor ? { cursor } : {}),
        ...(options?.order ? { order: options.order } : {}),
        ...(options?.activeAtMost !== undefined ? { activeAtMost: options.activeAtMost } : {}),
        ...(options?.skipCounts ? { skipCounts: true } : {})
      }),
    views: (items) => runtime.parts.bots.botItems.views(items),
    workers: async () =>
      scope.workers ? runtime.parts.bots.botWork.listActive(botId, chatRootSet) : [],
    staleDays,
    turn
  })
}
