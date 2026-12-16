import type { Bot } from '../../shared/bot-types'
import { isBotAgent } from '../../shared/bot-types'
import type { BotLane } from '../../shared/bots/bot-lanes'
import {
  botHomeActsFor,
  botHomeOpenable,
  sameBotHome,
  type BotHomeOf
} from '../../shared/bots/bot-home-of'
import { hostOffersNewChatAgent } from '../runtime/rpc/methods/bots-agent-choices'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { carryQueuedMessages } from './bot-chat-queued-carry'
import { closeReplacedBotChat } from './bot-chat-replacement'
import { botOnAgent, requireStructuredHost, startBotSession } from './bot-chat-session'
import { botHomeOfChat } from './bot-conversation-acts-for'
import {
  BotLaneReplaceDeferredError,
  verifyBotLaneSafeToReplace,
  type BotLaneReplaceDeferredReason
} from './bot-lane-idle-guard'
import { withBotLaneLock } from './bot-lane-lock'
import { commitBotLaneReplacement } from './bot-lane-replacement'
import { botLaneState, botLaneView, requireBotLane, saveBotLaneRecord } from './bot-lane-reads'

export type ResetBotLaneOptions = {
  handover?: boolean
  onlyIfGone?: boolean
  expectedLaneId?: string
  expectedVersion?: number
  expectedChatId?: string | null
  expectedSessionId?: string | null
  requireIdle?: boolean
  startSession?: typeof startBotSession
  closeSession?: typeof closeReplacedBotChat
}

export async function resetBotLane(
  runtime: OrcaRuntimeService,
  bot: Bot,
  homeOf: BotHomeOf,
  slug: string,
  options: ResetBotLaneOptions = {}
): Promise<BotLane> {
  return withBotLaneLock(bot.id, homeOf, slug, async () => {
    const lane = requireBotLane(runtime, bot.id, homeOf, slug)
    if (!botHomeOpenable(bot, homeOf)) {
      throw new Error('bot_not_shared')
    }
    const view = botLaneView(runtime, bot, lane)
    if (
      (options.expectedLaneId && options.expectedLaneId !== lane.id) ||
      (options.expectedVersion !== undefined && options.expectedVersion !== lane.version) ||
      (options.expectedChatId !== undefined && options.expectedChatId !== lane.currentChatId) ||
      (options.expectedSessionId !== undefined &&
        options.expectedSessionId !== view.currentSessionId)
    ) {
      throw new BotLaneReplaceDeferredError('lane_version_conflict')
    }
    if (options.onlyIfGone && view.currentSessionId) {
      return lane
    }
    const checkIdle = (targetLane: BotLane, sessionId: string) =>
      verifyBotLaneSafeToReplace(runtime, bot, targetLane, botLaneState(runtime), sessionId)
    if (
      options.requireIdle &&
      view.currentSessionId &&
      !(await checkIdle(lane, view.currentSessionId))
    ) {
      throw new BotLaneReplaceDeferredError('lane_session_busy')
    }
    const defaults = lane.defaults
    if (defaults?.agent && !isBotAgent(defaults.agent)) {
      throw new Error('lane_invalid_agent')
    }
    const agent = defaults?.agent && isBotAgent(defaults.agent) ? defaults.agent : bot.agent
    const configured = botOnAgent(bot, agent)
    if (
      homeOf !== 'owner' &&
      agent !== bot.agent &&
      !(await hostOffersNewChatAgent(runtime, agent))
    ) {
      throw new Error('agent_not_offered')
    }
    const start = options.startSession ?? startBotSession
    const closeChat = options.closeSession ?? closeReplacedBotChat
    const nextId = await start(
      runtime,
      {
        ...configured,
        launch: {
          ...configured.launch,
          ...(defaults?.model ? { model: defaults.model } : {}),
          ...(defaults?.effort
            ? { options: { ...configured.launch?.options, effort: defaults.effort } }
            : {})
        }
      },
      {
        background: true,
        actsFor: { actsFor: botHomeActsFor(bot, homeOf) },
        userConversationName: lane.name
      }
    )
    const oldId = lane.currentChatId
    const latest = requireBotLane(runtime, bot.id, homeOf, slug)
    const latestView = botLaneView(runtime, bot, latest)
    const abortNext = async (code: BotLaneReplaceDeferredReason): Promise<never> => {
      await closeChat(runtime, nextId).catch(() => undefined)
      throw new BotLaneReplaceDeferredError(code)
    }
    if (
      latest.id !== lane.id ||
      latest.version !== lane.version ||
      latest.currentChatId !== oldId ||
      (options.expectedSessionId !== undefined &&
        latestView.currentSessionId !== options.expectedSessionId)
    ) {
      return abortNext('lane_version_conflict')
    }
    const oldSessionId = latestView.currentSessionId ?? oldId
    let oldAlreadyClosed = false
    if (options.requireIdle && oldSessionId) {
      if (!(await checkIdle(latest, oldSessionId))) {
        return abortNext('lane_session_busy')
      }
      if (latestView.currentSessionId) {
        const closedOld = await closeChat(
          runtime,
          oldSessionId,
          undefined,
          (work) => work.sessionId === oldSessionId && work.state === 'idle'
        )
        if (!closedOld.stopped) {
          return abortNext('lane_session_busy')
        }
        oldAlreadyClosed = true
      }
    }
    const next = await commitBotLaneReplacement(
      lane,
      nextId,
      oldSessionId,
      options.handover ?? slug !== 'home',
      {
        db: runtime.getOrchestrationDb(),
        validate: () => {
          if (oldId && !sameBotHome(botHomeOfChat(runtime, bot, oldId), homeOf)) {
            throw new Error('lane_home_mismatch')
          }
        },
        save: (updated) => saveBotLaneRecord(runtime, updated, lane.version),
        close: (id) => closeChat(runtime, id),
        carry: async (from, to) =>
          carryQueuedMessages(await requireStructuredHost(runtime), from, to),
        oldAlreadyClosed
      }
    )
    runtime.notifyBotsChanged?.({ botIds: [bot.id], kinds: ['bot', 'chats'] })
    return next
  })
}
