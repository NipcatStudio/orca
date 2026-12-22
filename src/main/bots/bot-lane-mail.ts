import type { Bot } from '../../shared/bot-types'
import type { BotLane } from '../../shared/bots/bot-lanes'
import { botHomeOpenable, sameBotHome, type BotHomeOf } from '../../shared/bots/bot-home-of'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { botLaneState, botLaneView, requireBotLane, resetBotLane } from './bot-lanes'
import { botHomeMailSession } from './bot-mail-chat'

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
  await runtime.parts.chatHost.ensureStructuredAgentSessionHost()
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
      expectedLaneId: lane.id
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
  await runtime.parts.chatHost.ensureStructuredAgentSessionHost()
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
  const currentBot = runtime.parts.bots.records.list().find((entry) => entry.id === bot.id)
  if (
    !lane ||
    !currentBot ||
    lane.botId !== currentBot.id ||
    !botHomeOpenable(currentBot, lane.homeOf) ||
    lane.version !== target.version
  ) {
    return false
  }
  const destination =
    lane.state === 'archived' ? requireBotLane(runtime, bot.id, lane.homeOf, 'home') : lane
  return botLaneView(runtime, currentBot, destination).currentSessionId === target.sessionId
}
