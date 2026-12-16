import type { Automation } from '../../shared/automations/automation-definition'
import type { AutomationRun } from '../../shared/automations/history/automation-run'
import type { Bot } from '../../shared/bot-types'
import { isBotGroupMemberSession } from '../../shared/bots/bot-group'
import { sameBotHome, type BotHomeOf } from '../../shared/bots/bot-home-of'
import type { BotLane } from '../../shared/bots/bot-lanes'
import {
  inspectBotChatLane,
  resolveBotAutomationLaneMailTarget
} from '../bots/bot-lane-automation-delivery'
import {
  hostJournalStateDirectory,
  MANUAL_OWNER_MESSAGE_PROTECT_WINDOW_MS,
  tryReadLaneJournalSafety,
  verifyBotLaneSafeToReplace,
  type LaneJournalSafetySnapshot
} from '../bots/bot-lane-idle-guard'
import { botLaneState, botLaneView, resetBotLane } from '../bots/bot-lanes'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  effectiveAutomationReuseContextThreshold,
  shouldRollOverAutomationSessionContext,
  tryReadAutomationSessionContextBudget
} from './launch/automation-session-context-budget'

export {
  MANUAL_OWNER_MESSAGE_PROTECT_WINDOW_MS,
  resolveBotAutomationLaneMailTarget,
  tryReadLaneJournalSafety,
  type LaneJournalSafetySnapshot
}

/** Follows a retired lane member chat id to its active `lane.currentChatId` across resets. */
export function resolveActiveBotLaneChatId(
  runtime: OrcaRuntimeService,
  bot: Pick<Bot, 'id'>,
  chatId: string
): string | null {
  const inspected = inspectBotChatLane(runtime, bot, chatId)
  if (inspected.kind !== 'lane') {
    return null
  }
  const { lane } = inspected
  return lane.state === 'active' && lane.currentChatId && lane.currentChatId !== chatId
    ? lane.currentChatId
    : null
}

function resolveTargetLane(
  runtime: OrcaRuntimeService,
  bot: Bot,
  automation: Automation,
  destination: { chosenChat?: string; home: BotHomeOf }
): BotLane | null {
  try {
    if (destination.chosenChat) {
      if (isBotGroupMemberSession(destination.chosenChat)) {
        return null
      }
      const inspected = inspectBotChatLane(runtime, bot, destination.chosenChat)
      return inspected.kind === 'lane' && inspected.lane.state === 'active' ? inspected.lane : null
    }
    const explicitOptIn =
      typeof automation.maxReuseContextTokens === 'number' && automation.maxReuseContextTokens > 0
    if (!explicitOptIn) {
      return null
    }
    const state = botLaneState(runtime)
    return (
      state.lanes.find(
        (lane) =>
          lane.botId === bot.id &&
          lane.slug === 'home' &&
          lane.state === 'active' &&
          sameBotHome(lane.homeOf, destination.home)
      ) ?? null
    )
  } catch {
    return null
  }
}

export async function maybeRollOverBotAutomationChatLane(
  runtime: OrcaRuntimeService,
  bot: Bot,
  automation: Automation,
  run: Pick<AutomationRun, 'trigger'>,
  destination: { chosenChat?: string; home: BotHomeOf },
  options?: {
    now?: number
    stateDirectory?: string | null
    resetLane?: typeof resetBotLane
    gateOpen?: () => boolean
  }
): Promise<{ chatId?: string; carryoverSummary: string | null } | null> {
  if (options?.gateOpen && !options.gateOpen()) {
    return null
  }
  const threshold = effectiveAutomationReuseContextThreshold(automation, run.trigger)
  if (threshold <= 0) {
    return null
  }
  const lane = resolveTargetLane(runtime, bot, automation, destination)
  if (!lane) {
    return null
  }
  await runtime.ensureStructuredAgentSessionHost?.().catch(() => undefined)
  let laneState: ReturnType<typeof botLaneState>
  try {
    laneState = botLaneState(runtime)
  } catch {
    return null
  }
  const view = botLaneView(runtime, bot, lane)
  const sessionId = view.currentSessionId
  if (!sessionId) {
    return null
  }
  const host = getStructuredAgentSessionHost()
  const stateDir =
    options?.stateDirectory !== undefined ? options.stateDirectory : hostJournalStateDirectory(host)
  const budgetRead = await tryReadAutomationSessionContextBudget(stateDir, sessionId)
  if (!budgetRead.ok || !shouldRollOverAutomationSessionContext(budgetRead.budget, threshold)) {
    return null
  }
  const now = options?.now ?? Date.now()
  const explicitOptIn =
    typeof automation.maxReuseContextTokens === 'number' && automation.maxReuseContextTokens > 0
  const protectManualWindowNow = explicitOptIn ? null : now
  const safe = await verifyBotLaneSafeToReplace(runtime, bot, lane, laneState, sessionId, {
    requireJournal: true,
    stateDirectory: stateDir,
    protectManualWindowNow
  })
  if (!safe) {
    return null
  }
  if (options?.gateOpen && !options.gateOpen()) {
    return null
  }
  try {
    const resetFn = options?.resetLane ?? resetBotLane
    const reset = await resetFn(runtime, bot, lane.homeOf, lane.slug, {
      expectedLaneId: lane.id,
      expectedVersion: lane.version,
      expectedChatId: lane.currentChatId,
      expectedSessionId: sessionId,
      requireIdle: true,
      requireJournal: true,
      stateDirectory: stateDir,
      protectManualWindowNow,
      shouldProceed: options?.gateOpen
    })
    return {
      chatId: reset.currentChatId ?? undefined,
      carryoverSummary: budgetRead.budget.carryoverSummary
    }
  } catch {
    return null
  }
}
