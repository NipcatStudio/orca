import type { Bot } from '../../shared/bot-types'
import type { BotItemActor } from '../../shared/bots/bot-items'
import type { BotLane } from '../../shared/bots/bot-lanes'
import { botHomeOpenable, sameBotHome, type BotHomeOf } from '../../shared/bots/bot-home-of'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { shouldMailLaneAssign } from './bot-items-input'
import type { BotItemRecord } from './bot-items-schema'
import { inspectBotChatLane } from './bot-lane-automation-target'
import { isBotLaneReplacementPending } from './bot-lane-lock'
import { botLaneState, botLaneView, requireBotLane, resetBotLane } from './bot-lanes'
import { botHomeMailSession } from './bot-mail-chat'

export { shouldMailLaneAssign }

export function isLaneMailReplacementPending(
  runtime: OrcaRuntimeService,
  bot: Pick<Bot, 'id'>,
  laneId?: string | null,
  fallbackChatId?: string | null
): boolean {
  if (laneId) {
    if (isBotLaneReplacementPending(runtime, laneId)) {
      return true
    }
    try {
      const lanes = botLaneState(runtime).lanes
      const lane = lanes.find((entry) => entry.id === laneId)
      if (lane?.state === 'archived') {
        const home = lanes.find(
          (entry) =>
            entry.botId === lane.botId &&
            sameBotHome(entry.homeOf, lane.homeOf) &&
            entry.slug === 'home' &&
            entry.state === 'active'
        )
        if (home && isBotLaneReplacementPending(runtime, home.id)) {
          return true
        }
      }
    } catch {
      return false
    }
  }
  if (fallbackChatId) {
    const inspected = inspectBotChatLane(runtime, bot, fallbackChatId)
    if (inspected.kind === 'lane' && isBotLaneReplacementPending(runtime, inspected.lane.id)) {
      return true
    }
  }
  return false
}

type LaneMailLookupRuntime = {
  requireStore?: () => { getBotLanes?: () => { lanes: readonly BotLane[] } | undefined }
  botItems: { chatRootOf: (sessionId: string) => string }
}

export function laneRecipientChatId(runtime: LaneMailLookupRuntime, lane: BotLane): string | null {
  const lanes = runtime.requireStore?.()?.getBotLanes?.()?.lanes
  const active =
    lane.state === 'archived'
      ? lanes?.find(
          (entry) =>
            entry.botId === lane.botId &&
            sameBotHome(entry.homeOf, lane.homeOf) &&
            entry.slug === 'home' &&
            entry.state === 'active'
        )
      : lane
  return active?.currentChatId ? runtime.botItems.chatRootOf(active.currentChatId) : null
}

export function itemRecipientChatId(
  runtime: LaneMailLookupRuntime,
  item: Pick<BotItemRecord, 'chatId' | 'laneId'>
): string | null | undefined {
  if (!item.laneId) {
    return undefined
  }
  const lane = runtime
    .requireStore?.()
    ?.getBotLanes?.()
    ?.lanes.find((entry) => entry.id === item.laneId)
  return lane ? laneRecipientChatId(runtime, lane) : undefined
}

export function shouldMailRuntimeLaneAssign(
  runtime: LaneMailLookupRuntime,
  item: Pick<BotItemRecord, 'chatId' | 'laneId'>,
  actor: BotItemActor,
  toLaneId: string | null | undefined = item.laneId
): boolean {
  if (!toLaneId) {
    return shouldMailLaneAssign(actor, item.chatId)
  }
  const lane = runtime
    .requireStore?.()
    ?.getBotLanes?.()
    ?.lanes.find((entry) => entry.id === toLaneId)
  return shouldMailLaneAssign(actor, lane ? laneRecipientChatId(runtime, lane) : undefined)
}

export function assertLanePeople(
  lane: BotLane,
  botId: string,
  accounts: readonly string[] | null
): void {
  if (
    lane.botId !== botId ||
    (lane.homeOf === 'owner' ? accounts !== null : !accounts?.includes(lane.homeOf.accountId))
  ) {
    throw new Error('lane_access_denied')
  }
}

export async function laneMailTarget(
  runtime: OrcaRuntimeService,
  bot: Bot,
  laneId: string,
  accounts: readonly string[] | null,
  homeOf?: BotHomeOf,
  allowCreate = true
): Promise<{
  sessionId: string
  laneId: string
  version: number
  archivedNote?: string
}> {
  await runtime.ensureStructuredAgentSessionHost()
  let lane = botLaneState(runtime).lanes.find((entry) => entry.id === laneId)
  if (!lane) {
    throw new Error('lane_not_found')
  }
  assertLanePeople(lane, bot.id, accounts)
  if ((homeOf && !sameBotHome(homeOf, lane.homeOf)) || !botHomeOpenable(bot, lane.homeOf)) {
    throw new Error('lane_access_denied')
  }
  const original = lane
  if (lane.state === 'archived') {
    const home = requireBotLane(runtime, bot.id, lane.homeOf, 'home')
    const sessionId = allowCreate
      ? await botHomeMailSession(runtime, bot, lane.homeOf)
      : botLaneView(runtime, bot, home).currentSessionId
    if (!sessionId) {
      throw new Error('lane_session_unavailable')
    }
    return {
      sessionId,
      laneId,
      version: lane.version,
      archivedNote: `[Orca: Original lane ${lane.name} / ${lane.slug} is archived; this reply was delivered to Home.]`
    }
  }
  let sessionId = botLaneView(runtime, bot, lane).currentSessionId
  if (!sessionId) {
    if (!allowCreate) {
      throw new Error('lane_session_unavailable')
    }
    lane = await resetBotLane(runtime, bot, lane.homeOf, lane.slug, {
      onlyIfGone: true,
      expectedLaneId: lane.id,
      expectedVersion: lane.version,
      expectedChatId: lane.currentChatId
    })
    sessionId = botLaneView(runtime, bot, lane).currentSessionId
  }
  if (!sessionId) {
    throw new Error('lane_session_unavailable')
  }
  return { sessionId, laneId: original.id, version: lane.version }
}

export async function namedLaneMailTarget(
  runtime: OrcaRuntimeService,
  bot: Bot,
  homeOf: BotHomeOf,
  slug: string,
  allowCreate: boolean
) {
  await runtime.ensureStructuredAgentSessionHost()
  const lane = requireBotLane(runtime, bot.id, homeOf, slug)
  const target = await laneMailTarget(
    runtime,
    bot,
    lane.id,
    homeOf === 'owner' ? null : [homeOf.accountId],
    homeOf,
    allowCreate
  )
  const current = requireBotLane(runtime, bot.id, homeOf, slug)
  if (current.id !== lane.id || target.archivedNote) {
    throw new Error('lane_version_conflict')
  }
  return target
}

export function laneMailStillCurrent(
  runtime: OrcaRuntimeService,
  bot: Bot,
  target: { laneId: string; version: number; sessionId: string }
): boolean {
  const lane = botLaneState(runtime).lanes.find((entry) => entry.id === target.laneId)
  const currentBot = runtime.bots.list().find((entry) => entry.id === bot.id)
  if (
    !lane ||
    !currentBot ||
    lane.botId !== currentBot.id ||
    !botHomeOpenable(currentBot, lane.homeOf) ||
    lane.version !== target.version ||
    isBotLaneReplacementPending(runtime, target.laneId)
  ) {
    return false
  }
  const destination =
    lane.state === 'archived' ? requireBotLane(runtime, bot.id, lane.homeOf, 'home') : lane
  if (isBotLaneReplacementPending(runtime, destination.id)) {
    return false
  }
  return botLaneView(runtime, currentBot, destination).currentSessionId === target.sessionId
}
