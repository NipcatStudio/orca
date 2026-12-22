import type { Bot } from '#shared/bot-types'
import type { BotHomeOf } from '#shared/bots/chats/bot-home-of'
import { sameBotHome } from '#shared/bots/chats/bot-home-of'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { botLaneState, botLaneView } from './bot-lanes'
import { BotDispatchPlacement } from './work/bot-chat-dispatches'

export async function listBotLaneViews(runtime: OrcaRuntimeService, bot: Bot, homeOf: BotHomeOf) {
  const state = botLaneState(runtime)
  const lanes = state.lanes.filter(
    (lane) => lane.botId === bot.id && sameBotHome(lane.homeOf, homeOf)
  )
  return Promise.all(
    lanes
      .sort((a, b) => (a.slug === 'home' ? -1 : b.slug === 'home' ? 1 : a.sortOrder - b.sortOrder))
      .map(async (lane) => {
        const view = botLaneView(runtime, bot, lane)
        const memberships = state.memberships.filter((member) => member.laneId === lane.id)
        const roots = new Set(memberships.map((member) => member.chatId))
        if (view.currentSessionId) {
          roots.add(view.currentSessionId)
        }
        const workers = new BotDispatchPlacement(
          (id) =>
            roots.has(runtime.parts.bots.botItems.chatRootOf(id))
              ? runtime.parts.bots.botItems.chatRootOf(id)
              : null,
          () => null,
          { orcaSessionIds: [...roots], paneKeys: [] }
        )
          .walk(runtime.parts.orchestration.getOrchestrationDb())
          .dispatches()
        const { counts } = await runtime.parts.bots.botItems.store().list({
          botId: bot.id,
          laneId: lane.id,
          statuses: [],
          limit: 0,
          actsForAccounts: homeOf === 'owner' ? null : [homeOf.accountId]
        })
        return {
          ...view,
          memberships,
          itemCounts: counts,
          activeWorkerCount: workers.filter((worker) => !worker.settled).length,
          openItemCount:
            (counts.planned ?? 0) +
            (counts.working ?? 0) +
            (counts.waiting ?? 0) +
            (counts.needs_you ?? 0)
        }
      })
  )
}
