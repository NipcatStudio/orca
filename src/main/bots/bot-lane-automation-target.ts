import type { Bot } from '#shared/bot-types'
import { isBotGroupMemberSession } from '#shared/bots/groups/bot-group'
import type { BotLane } from '#shared/bots/bot-lanes'
import { AutomationRetryableStartError } from '../automations/launch/automation-launch'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { botChatMailReachNow } from '../runtime/rpc/methods/bots/chats/chat-reach'
import { isBotLaneReplaceDeferredError, isBotLaneSessionCurrentlyIdle } from './bot-lane-idle-guard'
import { withBotLaneLock } from './bot-lane-lock'
import { resetBotLane } from './bot-lane-reset'

export const MAX_LANE_DELIVERY_ATTEMPTS = 3

export type BotChatLaneInspection =
  | { kind: 'lane'; lane: BotLane }
  | { kind: 'not-a-lane' }
  | { kind: 'lookup-failed' }

export function inspectBotChatLane(
  runtime: OrcaRuntimeService,
  bot: Pick<Bot, 'id'>,
  chatId: string
): BotChatLaneInspection {
  if (isBotGroupMemberSession(chatId)) {
    return { kind: 'not-a-lane' }
  }
  if (typeof runtime.parts.host.requireStore !== 'function') {
    return { kind: 'lookup-failed' }
  }
  try {
    const store = runtime.parts.host.requireStore()
    if (!store || typeof store.getBotLanes !== 'function') {
      return { kind: 'lookup-failed' }
    }
    const state = store.getBotLanes()
    if (!state) {
      return { kind: 'lookup-failed' }
    }
    const root = runtime.parts.bots.botItems?.chatRootOf(chatId) ?? chatId
    const member = state.memberships.find((entry) => entry.chatId === root)
    if (!member) {
      const direct = state.lanes.find((entry) => entry.currentChatId === root)
      if (!direct) {
        return { kind: 'not-a-lane' }
      }
      return direct.botId === bot.id ? { kind: 'lane', lane: direct } : { kind: 'not-a-lane' }
    }
    const lane = state.lanes.find((entry) => entry.id === member.laneId)
    if (!lane) {
      return { kind: 'lookup-failed' }
    }
    return lane.botId === bot.id ? { kind: 'lane', lane } : { kind: 'not-a-lane' }
  } catch {
    return { kind: 'lookup-failed' }
  }
}

/** Resolves a lane member `chatId` (including a reopened retired generation) strictly to the lane's
 *  current active generation, failing closed with a retryable error on store/reach ambiguity. */
export async function resolveBotAutomationLaneMailTarget(
  runtime: OrcaRuntimeService,
  bot: Bot,
  chatId: string
): Promise<{ handledByLane: boolean; target: { sessionId: string } | null }> {
  if (isBotGroupMemberSession(chatId)) {
    return { handledByLane: false, target: null }
  }
  await runtime.parts.chatHost.ensureStructuredAgentSessionHost().catch(() => undefined)
  for (let attempt = 0; attempt < MAX_LANE_DELIVERY_ATTEMPTS; attempt++) {
    const inspected = inspectBotChatLane(runtime, bot, chatId)
    if (inspected.kind === 'lookup-failed') {
      throw new AutomationRetryableStartError(
        'Bot lane state could not be verified for automation delivery.'
      )
    }
    if (inspected.kind === 'not-a-lane') {
      return { handledByLane: false, target: null }
    }
    const { lane } = inspected
    if (lane.state !== 'active') {
      return { handledByLane: true, target: null }
    }
    const step = await withBotLaneLock(bot.id, lane.homeOf, lane.slug, async () => {
      const latest = inspectBotChatLane(runtime, bot, chatId)
      if (latest.kind === 'lookup-failed') {
        throw new AutomationRetryableStartError(
          'Bot lane state could not be verified for automation delivery.'
        )
      }
      if (latest.kind !== 'lane' || latest.lane.id !== lane.id) {
        return { kind: 'retry' as const }
      }
      if (latest.lane.state !== 'active') {
        return { kind: 'done' as const, target: null }
      }
      const currentId = latest.lane.currentChatId
      if (currentId !== null) {
        const reach = botChatMailReachNow(runtime, bot, currentId)
        if (reach.kind === 'reachable') {
          return { kind: 'done' as const, target: { sessionId: reach.sessionId } }
        }
        if (reach.kind !== 'closed' || !isBotLaneSessionCurrentlyIdle(currentId)) {
          throw new AutomationRetryableStartError(
            `Lane ${latest.lane.slug} session ${currentId} is temporarily unavailable.`
          )
        }
      }
      return { kind: 'ensure-gone' as const, lane: latest.lane }
    })
    if (step.kind === 'done') {
      return { handledByLane: true, target: step.target }
    }
    if (step.kind === 'ensure-gone') {
      try {
        await resetBotLane(runtime, bot, step.lane.homeOf, step.lane.slug, {
          onlyIfGone: true,
          expectedLaneId: step.lane.id,
          expectedVersion: step.lane.version,
          expectedChatId: step.lane.currentChatId
        })
      } catch (error) {
        if (isBotLaneReplaceDeferredError(error) && error.code === 'lane_version_conflict') {
          continue
        }
        throw error
      }
    }
  }
  throw new AutomationRetryableStartError(
    'Bot lane generation changed concurrently during resolution; retry.'
  )
}
