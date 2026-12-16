import type { Bot } from '../../shared/bot-types'
import type { BotHomeOf } from '../../shared/bots/bot-home-of'
import { AutomationRetryableStartError } from '../automations/launch/automation-launch'
import { botChatGone } from '../runtime/integrations/automations/runtime-automation-target'
import { readAgentSessionRecordStore } from '../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { botChatMailReachNow } from '../runtime/rpc/methods/bots-chats'
import type { Delivered } from './bot-chat-delivery'
import type { botChatSessions } from './bot-chat-session'
import {
  inspectBotChatLane,
  MAX_LANE_DELIVERY_ATTEMPTS,
  resolveBotAutomationLaneMailTarget,
  type BotChatLaneInspection
} from './bot-lane-automation-target'
import { isBotLaneReplaceDeferredError, isBotLaneSessionCurrentlyIdle } from './bot-lane-idle-guard'
import { withBotLaneLock } from './bot-lane-lock'
import { resetBotLane } from './bot-lane-reset'
import type { BotRunFields } from './bot-run-message-body'
import type { BotRunSend } from './bot-run-turn-watch'

export { inspectBotChatLane, resolveBotAutomationLaneMailTarget, type BotChatLaneInspection }

function withoutConversation(run: BotRunFields | undefined): BotRunFields | undefined {
  if (!run?.automationRun?.toConversation) {
    return run
  }
  const { toConversation: _dropped, ...automationRun } = run.automationRun
  return { ...run, automationRun }
}

/** Delivers an automation turn to `chatId` under the target lane's mutex and generation fence so
 *  store lookup failures or concurrent lane resets never route into a retired generation. */
export async function deliverBotAutomationChat(
  runtime: OrcaRuntimeService,
  chats: Pick<ReturnType<typeof botChatSessions>, 'sendToChat' | 'sendToSession'>,
  toRunSend: (sent: Delivered) => BotRunSend,
  bot: Bot,
  chatId: string,
  text: string,
  run?: BotRunFields,
  homeIfGone?: BotHomeOf
): Promise<BotRunSend> {
  await runtime.ensureStructuredAgentSessionHost().catch(() => undefined)
  for (let attempt = 0; attempt < MAX_LANE_DELIVERY_ATTEMPTS; attempt++) {
    const inspected = inspectBotChatLane(runtime, bot, chatId)
    if (inspected.kind === 'lookup-failed') {
      throw new AutomationRetryableStartError(
        'Bot lane state could not be verified for automation delivery.'
      )
    }
    if (inspected.kind === 'not-a-lane') {
      const reach = botChatMailReachNow(runtime, bot, chatId)
      if (reach.kind === 'reachable') {
        let abortReason: 'promoted' | 'lookup-failed' | null = null
        const guardedRun: BotRunFields = {
          ...run,
          beforeDelivery: () => {
            if (run?.beforeDelivery && !run.beforeDelivery()) {
              return false
            }
            const live = inspectBotChatLane(runtime, bot, chatId)
            if (live.kind === 'lookup-failed') {
              abortReason = 'lookup-failed'
              return false
            }
            if (live.kind === 'lane') {
              abortReason = 'promoted'
              return false
            }
            return true
          }
        }
        try {
          const sent = await chats.sendToSession(bot.id, reach.sessionId, text, guardedRun)
          if (abortReason === 'lookup-failed') {
            throw new AutomationRetryableStartError(
              'Bot lane state could not be verified during send admission.'
            )
          }
          if (abortReason === 'promoted') {
            continue
          }
          return toRunSend(sent)
        } catch (error) {
          if (abortReason === 'lookup-failed') {
            throw new AutomationRetryableStartError(
              'Bot lane state could not be verified during send admission.'
            )
          }
          if (abortReason === 'promoted') {
            continue
          }
          throw error
        }
      }
      const store = readAgentSessionRecordStore()
      if (!store || (reach.kind === 'unavailable' && !isBotLaneSessionCurrentlyIdle(chatId))) {
        throw new AutomationRetryableStartError(`Chat ${chatId} is temporarily unavailable.`)
      }
      if (homeIfGone) {
        return toRunSend(
          await chats.sendToChat(bot.id, homeIfGone, text, undefined, withoutConversation(run))
        )
      }
      throw new Error(botChatGone(bot.name, chatId))
    }

    const { lane } = inspected
    if (lane.state !== 'active') {
      if (homeIfGone) {
        return toRunSend(
          await chats.sendToChat(bot.id, homeIfGone, text, undefined, withoutConversation(run))
        )
      }
      throw new Error(botChatGone(bot.name, chatId))
    }

    const step = await withBotLaneLock(bot.id, lane.homeOf, lane.slug, async () => {
      const latest = inspectBotChatLane(runtime, bot, chatId)
      if (latest.kind === 'lookup-failed') {
        throw new AutomationRetryableStartError(
          'Bot lane state could not be verified for automation delivery.'
        )
      }
      if (latest.kind !== 'lane' || latest.lane.id !== lane.id || latest.lane.state !== 'active') {
        return { kind: 'retry' as const }
      }
      const activeLane = latest.lane
      const currentId = activeLane.currentChatId
      if (currentId === null) {
        return { kind: 'ensure-gone' as const, lane: activeLane }
      }
      const reach = botChatMailReachNow(runtime, bot, currentId)
      if (
        reach.kind === 'unavailable' ||
        (reach.kind === 'closed' && !isBotLaneSessionCurrentlyIdle(currentId))
      ) {
        throw new AutomationRetryableStartError(
          `Lane ${activeLane.slug} session ${currentId} is temporarily unavailable.`
        )
      }
      if (reach.kind === 'closed') {
        return { kind: 'ensure-gone' as const, lane: activeLane }
      }
      let abortReason: 'moved' | 'lookup-failed' | null = null
      const guardedRun: BotRunFields = {
        ...run,
        beforeDelivery: () => {
          if (run?.beforeDelivery && !run.beforeDelivery()) {
            return false
          }
          const live = inspectBotChatLane(runtime, bot, chatId)
          if (live.kind === 'lookup-failed') {
            abortReason = 'lookup-failed'
            return false
          }
          if (
            live.kind !== 'lane' ||
            live.lane.id !== activeLane.id ||
            live.lane.state !== 'active' ||
            live.lane.version !== activeLane.version ||
            live.lane.currentChatId !== currentId
          ) {
            abortReason = 'moved'
            return false
          }
          const liveReach = botChatMailReachNow(runtime, bot, currentId)
          if (liveReach.kind !== 'reachable' || liveReach.sessionId !== reach.sessionId) {
            abortReason = 'moved'
            return false
          }
          return true
        }
      }
      try {
        const sent = await chats.sendToSession(bot.id, reach.sessionId, text, guardedRun)
        if (abortReason === 'lookup-failed') {
          throw new AutomationRetryableStartError(
            'Bot lane state could not be verified during send admission.'
          )
        }
        if (abortReason === 'moved') {
          return { kind: 'retry' as const }
        }
        return { kind: 'sent' as const, result: toRunSend(sent) }
      } catch (error) {
        if (abortReason === 'lookup-failed') {
          throw new AutomationRetryableStartError(
            'Bot lane state could not be verified during send admission.'
          )
        }
        if (abortReason === 'moved') {
          return { kind: 'retry' as const }
        }
        throw error
      }
    })

    if (step.kind === 'sent') {
      return step.result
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
    'Bot lane generation changed concurrently during delivery; retry.'
  )
}
