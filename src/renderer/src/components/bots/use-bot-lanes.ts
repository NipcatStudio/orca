import { useCallback } from 'react'
import { botRefKey, callBotRpc, type BotRef } from '@/lib/bot-hosts'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import type { Bot } from '../../../../shared/bot-types'
import type { BotChangeKind } from '../../../../shared/bots/bot-change-scope'
import type {
  BotLane,
  BotLaneDefaults,
  BotLaneEdit,
  BotLaneUpdateResult,
  BotLaneView
} from '../../../../shared/bots/bot-lanes'
import { reuseEqualJson } from '../../../../shared/reuse-equal-json'
import {
  createBotHostRead,
  useBotHostRead,
  type BotHostRead,
  type BotHostReadState
} from './use-bot-host-read'
import { useBotHostReadPending, useBotHostReadState } from './use-bot-host-read-state'

const NO_LANES: readonly BotLaneView[] = []
const LANE_READ_GAP_MS = 300
const KEPT_LANE_LISTS = 20
const LANE_KINDS: readonly BotChangeKind[] = ['bot', 'chats', 'items', 'workers']

export type BotLaneCreateInput = {
  slug: string
  name: string
  purpose: string
  charter?: string
  defaults?: BotLaneDefaults
  externalSyncDefault?: boolean
  fromChat?: string
  keepChatAgent?: boolean
  migrateOpenItems?: boolean
}

export type BotLaneUpdateInput = BotLaneEdit & {
  resetIfChanged?: boolean
}

function isMethodNotFound(error: unknown): boolean {
  return error instanceof RuntimeRpcCallError && error.code === 'method_not_found'
}

async function fetchBotLanes(bot: BotRef): Promise<BotLaneView[]> {
  try {
    const result = await callBotRpc<{ lanes: BotLaneView[] }>(bot, 'bots.lanes', { botId: bot.id })
    return result.lanes
  } catch (error) {
    if (isMethodNotFound(error)) {
      return []
    }
    throw error
  }
}

const lanesRead: BotHostRead<readonly BotLaneView[]> = createBotHostRead<readonly BotLaneView[]>(
  'bots.lanes',
  (result: { lanes: BotLaneView[] }) => result.lanes,
  'Failed to read bot lanes:',
  LANE_KINDS,
  LANE_READ_GAP_MS,
  KEPT_LANE_LISTS,
  {
    partsOf: () => null,
    maxParts: 0,
    load: async (bot, previous, _ask, _show, live) => {
      const next = await fetchBotLanes(bot)
      return live() ? reuseEqualJson(previous, next) : (previous ?? next)
    }
  }
)

/** Live lane list for `bot`, re-read when the bot, its chats, items, or workers change. */
export function useBotLanes(
  bot: Bot | null,
  rereadHeld = true
): {
  lanes: readonly BotLaneView[]
  state: BotHostReadState
  refreshFailed: boolean
  landed: boolean
  pending: boolean
  retry: () => void
} {
  const lanes = useBotHostRead(lanesRead, bot, undefined, undefined, rereadHeld) ?? NO_LANES
  const pending = useBotHostReadPending(lanesRead, bot)
  return { lanes, ...useBotHostReadState(lanesRead, bot), pending }
}

/** Last cached lanes for `bot` without subscribing. */
export function botLanesLastRead(bot: BotRef): readonly BotLaneView[] | null {
  return lanesRead.snapshot(botRefKey(bot))
}

/** Triggers an immediate background refresh of `bot`'s lanes read. */
export function refreshBotLanes(bot: BotRef): void {
  lanesRead.request(bot)
}

/** Reads `bot`'s current lanes directly from its host (returns `[]` on older hosts). */
export async function readBotLanesFresh(bot: BotRef): Promise<readonly BotLaneView[]> {
  const lanes = await fetchBotLanes(bot)
  lanesRead.request(bot)
  return lanes
}

export async function createBotLaneRpc(bot: BotRef, input: BotLaneCreateInput): Promise<BotLane> {
  const lane = await callBotRpc<BotLane>(bot, 'bots.lane.create', {
    botId: bot.id,
    ...input
  })
  lanesRead.request(bot)
  return lane
}

export async function updateBotLaneRpc(
  bot: BotRef,
  slug: string,
  input: BotLaneUpdateInput
): Promise<BotLaneUpdateResult> {
  const lane = await callBotRpc<BotLaneUpdateResult>(bot, 'bots.lane.update', {
    botId: bot.id,
    slug,
    ...input
  })
  lanesRead.request(bot)
  return lane
}

export async function resetBotLaneRpc(
  bot: BotRef,
  slug: string,
  options: { handover?: boolean; onlyIfGone?: boolean } = {}
): Promise<BotLaneView> {
  const lane = await callBotRpc<BotLaneView>(bot, 'bots.lane.reset', {
    botId: bot.id,
    slug,
    ...options
  })
  lanesRead.request(bot)
  return lane
}

export async function archiveBotLaneRpc(bot: BotRef, slug: string): Promise<BotLane> {
  const lane = await callBotRpc<BotLane>(bot, 'bots.lane.archive', {
    botId: bot.id,
    slug
  })
  lanesRead.request(bot)
  return lane
}

/** Convenience hook returning a stable refresh callback for `bot`'s lanes. */
export function useRefreshBotLanes(bot: BotRef | null): () => void {
  const hostId = bot?.hostId
  const id = bot?.id
  return useCallback(() => {
    if (hostId && id) {
      lanesRead.request({ hostId, id })
    }
  }, [hostId, id])
}
