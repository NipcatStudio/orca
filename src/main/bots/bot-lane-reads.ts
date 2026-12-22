import type { Bot } from '#shared/bot-types'
import {
  botLaneMatchesDefaults,
  type BotLane,
  type BotLaneStore,
  type BotLaneView
} from '#shared/bots/bot-lanes'
import { sameBotHome, type BotHomeOf } from '#shared/bots/chats/bot-home-of'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { botChatTakingMailNow } from '../runtime/rpc/methods/bots/chats/chat-reach'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { isBotLaneSessionCurrentlyIdle } from './bot-lane-idle-guard'

export function botLaneState(runtime: OrcaRuntimeService): BotLaneStore {
  const state = runtime.parts.host.requireStore().getBotLanes?.()
  if (!state) {
    throw new Error('bot_lanes_unavailable')
  }
  return state
}

export function laneOfChat(runtime: OrcaRuntimeService, chatId: string): BotLane | undefined {
  const state = botLaneState(runtime)
  const root = runtime.parts.bots.botItems.chatRootOf(chatId)
  const member = state.memberships.find((entry) => entry.chatId === root)
  return member && state.lanes.find((lane) => lane.id === member.laneId)
}

export function requireBotLane(
  runtime: OrcaRuntimeService,
  botId: string,
  homeOf: BotHomeOf,
  slug: string
): BotLane {
  const candidates = botLaneState(runtime).lanes.filter(
    (lane) => lane.botId === botId && sameBotHome(lane.homeOf, homeOf) && lane.slug === slug
  )
  const lane = candidates.find((entry) => entry.state === 'active')
  if (!lane) {
    throw new Error(candidates.length ? 'lane_archived' : 'lane_not_found')
  }
  return lane
}

export function botLaneView(runtime: OrcaRuntimeService, bot: Bot, lane: BotLane): BotLaneView {
  const currentSessionId = lane.currentChatId
    ? (botChatTakingMailNow(runtime, bot, lane.currentChatId)?.sessionId ?? null)
    : null
  const record = currentSessionId
    ? (readAgentSessionRecordStore()?.getRecord(currentSessionId) ?? null)
    : null
  const activeAgent = record?.provider ?? null
  const activeModel = record?.options?.model?.trim() || null
  return {
    ...lane,
    currentSessionId,
    activeAgent,
    activeModel,
    activeSessionBusy: currentSessionId ? !isBotLaneSessionCurrentlyIdle(currentSessionId) : false,
    matchesDefaults: botLaneMatchesDefaults(bot, lane.defaults, {
      agent: activeAgent,
      model: activeModel
    })
  }
}

export async function saveBotLaneRecord(
  runtime: OrcaRuntimeService,
  lane: BotLane,
  version: number | null
): Promise<void> {
  const store = runtime.parts.host.requireStore()
  if (!store.saveBotLane) {
    throw new Error('bot_lanes_unavailable')
  }
  await store.saveBotLane(lane, version)
}
