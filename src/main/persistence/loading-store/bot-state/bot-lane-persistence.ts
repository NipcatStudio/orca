import { isBotAgent, type Bot } from '#shared/bot-types'
import type { BotLane, BotLaneStore } from '#shared/bots/bot-lanes'
import { botHomeOpenable, withBotHome, botHome } from '#shared/bots/chats/bot-home-of'
import type { StoreRuntimeState } from '../store-runtime-state'
import type { PrimaryStateWriteOperations } from '../profile-writing/primary-state-writes'
import type { WriteSchedulingOperations } from '../profile-writing/write-scheduling'
import { emptyBotLanes, replaceBotLane } from './bot-lane-state'

export async function persistBotLane(
  context: {
    runtime: Pick<StoreRuntimeState, 'state'>
    writes: Pick<PrimaryStateWriteOperations, 'runDurableMutation'>
    scheduling: WriteSchedulingOperations
  },
  lane: BotLane,
  expectedVersion: number | null,
  bots: { get: () => Bot[]; set: (value: Bot[]) => void }
): Promise<void> {
  const { runtime, writes, scheduling } = context
  const error = await writes.runDurableMutation(() => {
    const previous = runtime.state.botLanes ?? emptyBotLanes()
    const old = previous.lanes.find((entry) => entry.id === lane.id)
    if ((old?.version ?? null) !== expectedVersion) {
      return { value: 'lane_version_conflict', persist: false }
    }
    let next: BotLaneStore
    try {
      next = replaceBotLane(previous, lane)
    } catch (error) {
      return { value: error instanceof Error ? error.message : 'lane_invalid', persist: false }
    }
    const before = bots.get()
    const bot = before.find((entry) => entry.id === lane.botId)
    if (!bot) {
      return { value: 'bot_not_found', persist: false }
    }
    if (!botHomeOpenable(bot, lane.homeOf)) {
      return { value: 'bot_not_shared', persist: false }
    }
    const homeChanged = lane.slug === 'home' && lane.currentChatId !== old?.currentChatId
    if (homeChanged) {
      const home = laneHomePointer(bot, lane)
      bots.set(before.map((entry) => (entry.id === bot.id ? { ...bot, ...home } : entry)))
    }
    runtime.state.botLanes = next
    scheduling.scheduleSave(
      homeChanged ? ['bots', 'botsNewerAgents', 'botOrder', 'botShares', 'botLanes'] : ['botLanes']
    )
    return {
      value: null,
      rollback: () => {
        if (homeChanged) {
          bots.set(
            bots
              .get()
              .map((current) =>
                current.id === bot.id && botHome(current, lane.homeOf) === lane.currentChatId
                  ? { ...current, ...restoreHomePointer(current, bot, lane.homeOf) }
                  : current
              )
          )
        }
        if (runtime.state.botLanes === next) {
          runtime.state.botLanes = previous
        }
      }
    }
  })
  if (error) {
    throw new Error(error)
  }
}

function laneHomePointer(bot: Bot, lane: BotLane) {
  if (lane.currentChatId !== null) {
    const preferred = lane.defaults?.agent
    return withBotHome(bot, lane.homeOf, {
      sessionId: lane.currentChatId,
      agent: preferred && isBotAgent(preferred) ? preferred : bot.agent
    })
  }
  return restoreHomePointer(bot, undefined, lane.homeOf)
}

function restoreHomePointer(current: Bot, before: Bot | undefined, homeOf: BotLane['homeOf']) {
  if (homeOf === 'owner') {
    return {
      chatSessionId: before?.chatSessionId ?? null,
      chatAgent: before?.chatAgent,
      chatStartedAt: before?.chatStartedAt
    }
  }
  const old = before?.shares?.find(
    (share) => share.kind === 'account' && share.accountId === homeOf.accountId
  )
  const previous = old?.kind === 'account' ? old : undefined
  return {
    shares: current.shares?.map((share) => {
      if (share.kind !== 'account' || share.accountId !== homeOf.accountId) {
        return share
      }
      return {
        ...share,
        homeSessionId: previous?.homeSessionId,
        homeAgent: previous?.homeAgent,
        homeStartedAt: previous?.homeStartedAt
      }
    })
  }
}
