import { listBotLaneViews } from '../bots/bot-lane-views'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  parseBridgeItemNumber,
  type BridgeItemsProvider,
  type BridgeLanesProvider
} from '../local-bridge-connector/local-bridge-targets'

export function runtimeBridgeLanesProvider(runtime: OrcaRuntimeService): BridgeLanesProvider {
  return (bot) => listBotLaneViews(runtime, bot, 'owner')
}

export function runtimeBridgeItemsProvider(runtime: OrcaRuntimeService): BridgeItemsProvider {
  return {
    listItems: async ({ bot, laneId, statuses, limit }) => {
      const store = await runtime.parts.bots.botItems.existingStore(false)
      if (!store) {
        return { items: [], total: 0, counts: {} }
      }
      const listed = await store.list({
        botId: bot.id,
        ...(laneId ? { laneId } : {}),
        statuses: statuses ? [...statuses] : [],
        limit: limit ?? 30,
        actsForAccounts: null
      })
      const items = await runtime.parts.bots.botItems.views(listed.items, true)
      // Why: upstream's list returns the items and per-status counts, no separate total.
      return { items, total: items.length, counts: listed.counts }
    },
    getItem: async ({ bot, selector, eventsLimit }) => {
      const store = await runtime.parts.bots.botItems.existingStore(false)
      if (!store) {
        return null
      }
      const num = parseBridgeItemNumber(selector)
      const record = num !== null ? await store.byNumber(num) : await store.get(selector.trim())
      if (!record || record.ownerBotId !== bot.id) {
        return null
      }
      return await runtime.parts.bots.botItems.showView(record, 0, eventsLimit ?? 15)
    }
  }
}
