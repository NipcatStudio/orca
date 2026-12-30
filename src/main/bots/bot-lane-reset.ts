import type { Bot } from '#shared/bot-types'
import { isBotAgent } from '#shared/bot-types'
import type { BotLane } from '#shared/bots/bot-lanes'
import {
  botHomeActsFor,
  botHomeOpenable,
  sameBotHome,
  type BotHomeOf
} from '#shared/bots/chats/bot-home-of'
import { AutomationRetryableStartError } from '../automations/launch/automation-launch'
import { hostOffersNewChatAgent } from '../runtime/rpc/methods/bots/roster/agent-choices'
import { botChatMailReachNow } from '../runtime/rpc/methods/bots/chats/chat-reach'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { carryQueuedMessages } from './chats/bot-chat-queued-carry'
import { closeReplacedBotChat } from './chats/bot-chat-replacement'
import { botOnAgent, requireStructuredHost, startBotSession } from './chats/bot-chat-session'
import { botHomeOfChat } from './access/bot-conversation-acts-for'
import { closeGuardedBotLaneCandidate } from './bot-lane-candidate-cleanup'
import {
  BotLaneReplaceDeferredError,
  isBotLaneSessionCurrentlyIdle,
  prepareBotLaneSafeReplacement,
  type BotLaneReplaceDeferredReason,
  type LaneSafetyFence
} from './bot-lane-idle-guard'
import { beginPendingBotLaneReplacement, withBotLaneLock } from './bot-lane-lock'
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
  requireJournal?: boolean
  stateDirectory?: string | null
  protectManualWindowNow?: number | null
  shouldProceed?: () => boolean
  startSession?: typeof startBotSession
  closeSession?: typeof closeReplacedBotChat
}

function drainDeferredLaneItemMail(runtime: OrcaRuntimeService): void {
  const botItems: unknown = runtime.parts.bots.botItems
  if (
    botItems &&
    typeof botItems === 'object' &&
    'sendOwedMail' in botItems &&
    typeof botItems.sendOwedMail === 'function'
  ) {
    void Promise.resolve(botItems.sendOwedMail()).catch(() => undefined)
  }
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
    if (options.shouldProceed && !options.shouldProceed()) {
      throw new BotLaneReplaceDeferredError('lane_reset_aborted')
    }
    if (options.onlyIfGone && lane.currentChatId !== null) {
      const reach = botChatMailReachNow(runtime, bot, lane.currentChatId)
      if (reach.kind === 'reachable') {
        return lane
      }
      if (reach.kind !== 'closed' || !isBotLaneSessionCurrentlyIdle(lane.currentChatId)) {
        throw new AutomationRetryableStartError(
          `Lane ${lane.slug} session ${lane.currentChatId} is temporarily unavailable.`
        )
      }
    }
    const prepareSafety = (targetLane: BotLane, sessionId: string) =>
      prepareBotLaneSafeReplacement(runtime, bot, targetLane, botLaneState(runtime), sessionId, {
        requireJournal: options.requireJournal,
        stateDirectory: options.stateDirectory,
        protectManualWindowNow: options.protectManualWindowNow
      })
    if (options.requireIdle) {
      if (lane.currentChatId !== null && !view.currentSessionId) {
        const reach = botChatMailReachNow(runtime, bot, lane.currentChatId)
        if (reach.kind !== 'closed' || !isBotLaneSessionCurrentlyIdle(lane.currentChatId)) {
          throw new BotLaneReplaceDeferredError('lane_session_busy')
        }
      }
      if (view.currentSessionId) {
        const initialSafety = await prepareSafety(lane, view.currentSessionId)
        if (!initialSafety.safe) {
          throw new BotLaneReplaceDeferredError('lane_session_busy')
        }
        initialSafety.fence.dispose()
      }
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
    const cleanupCandidate = (context: string) =>
      closeGuardedBotLaneCandidate(runtime, bot, nextId, closeChat, {
        stateDirectory: options.stateDirectory,
        context
      })
    let commitEntered = false
    let safetyFence: LaneSafetyFence | null = null
    let finishPendingReplacement: (() => void) | null = null
    try {
      const oldId = lane.currentChatId
      const latest = requireBotLane(runtime, bot.id, homeOf, slug)
      const latestView = botLaneView(runtime, bot, latest)
      const abortNext = (code: BotLaneReplaceDeferredReason): never => {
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
      if (options.shouldProceed && !options.shouldProceed()) {
        return abortNext('lane_reset_aborted')
      }
      if (options.onlyIfGone && oldId !== null) {
        const reach = botChatMailReachNow(runtime, bot, oldId)
        if (reach.kind === 'reachable') {
          await cleanupCandidate('only-if-gone-reachable')
          return latest
        }
        if (reach.kind !== 'closed' || !isBotLaneSessionCurrentlyIdle(oldId)) {
          throw new AutomationRetryableStartError(
            `Lane ${lane.slug} session ${oldId} is temporarily unavailable.`
          )
        }
      }
      if (options.requireIdle) {
        if (oldId !== null && !latestView.currentSessionId) {
          const reach = botChatMailReachNow(runtime, bot, oldId)
          if (reach.kind !== 'closed' || !isBotLaneSessionCurrentlyIdle(oldId)) {
            return abortNext('lane_session_busy')
          }
        }
        if (latestView.currentSessionId) {
          const latestSafety = await prepareSafety(latest, latestView.currentSessionId)
          if (!latestSafety.safe) {
            return abortNext('lane_session_busy')
          }
          safetyFence = latestSafety.fence
        }
      }
      const oldSessionId = options.onlyIfGone
        ? latestView.currentSessionId
        : options.requireIdle
          ? latestView.currentSessionId
          : (latestView.currentSessionId ?? oldId)
      const handover =
        options.handover ?? (options.requireIdle || options.onlyIfGone ? true : slug !== 'home')
      const db = runtime.parts.orchestration.getOrchestrationDb()
      finishPendingReplacement = beginPendingBotLaneReplacement(runtime, lane.id)
      commitEntered = true
      const next = await commitBotLaneReplacement(lane, nextId, oldSessionId, handover, {
        db,
        validate: () => {
          if (oldId && !sameBotHome(botHomeOfChat(runtime, bot, oldId), homeOf)) {
            throw new Error('lane_home_mismatch')
          }
          if (options.shouldProceed && !options.shouldProceed()) {
            throw new BotLaneReplaceDeferredError('lane_reset_aborted')
          }
          if (safetyFence && !safetyFence.verifySync()) {
            throw new BotLaneReplaceDeferredError('lane_session_busy')
          }
        },
        onBeforeSave: () => {
          if (safetyFence && !safetyFence.prepareClose(nextId)) {
            throw new BotLaneReplaceDeferredError('lane_session_busy')
          }
        },
        save: (updated, expectedVersion) =>
          saveBotLaneRecord(runtime, updated, expectedVersion ?? lane.version),
        close: (id) => closeChat(runtime, id),
        closeCandidate: () => cleanupCandidate('replacement-rollback'),
        ...(options.requireIdle
          ? {
              rollbackOnRefusedClose: true,
              closeOld: (id: string) =>
                closeChat(
                  runtime,
                  id,
                  undefined,
                  (work) =>
                    work.sessionId === id &&
                    work.state === 'idle' &&
                    (options.shouldProceed ? options.shouldProceed() : true) &&
                    safetyFence?.verifySync() === true
                )
            }
          : {}),
        carry: async (from, to) =>
          carryQueuedMessages(await requireStructuredHost(runtime), from, to, (run, from, to) =>
            runtime.parts.commands.automations.moveRunChat(run, from, to)
          )
      })
      runtime.parts.bots.notifyBotsChanged?.({ botIds: [bot.id], kinds: ['bot', 'chats'] })
      return next
    } catch (error) {
      if (!commitEntered) {
        await cleanupCandidate('pre-commit-failure')
      }
      throw error
    } finally {
      const hadPending = finishPendingReplacement !== null
      finishPendingReplacement?.()
      safetyFence?.dispose()
      if (hadPending) {
        drainDeferredLaneItemMail(runtime)
      }
    }
  })
}
