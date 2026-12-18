import type { Bot } from '../../shared/bot-types'
import type { BotRosterEntry } from '../../shared/bot-roster'
import type { BridgeConnectorSource, NormalizedBridgeRequest } from './local-bridge-protocol'
import { resolveBridgeBot } from './local-bridge-seam-events'
import {
  formatDetailedBridgeItem,
  normalizeBridgeItemStatuses,
  resolveBridgeLane,
  summarizeBridgeItem,
  summarizeBridgeLane,
  type BridgeItemsProvider,
  type BridgeLanesProvider
} from './local-bridge-targets'
import type { BridgeMachineInfo } from './local-bridge-tickets'

export type BridgeQueryContext = {
  source: BridgeConnectorSource
  connector: string
  machine?: BridgeMachineInfo
  defaultBotSelector?: string
  botsEnabled: () => boolean
  listBots: () => readonly Bot[]
  roster?: () => Promise<readonly BotRosterEntry[]>
  listLanes?: BridgeLanesProvider
  items?: BridgeItemsProvider
}

export async function dispatchBridgeReadQuery(
  ctx: BridgeQueryContext,
  parsed: Extract<
    NormalizedBridgeRequest,
    { kind: 'ping' | 'whoami' | 'list_bots' | 'list_lanes' | 'list_items' | 'get_item' }
  >
): Promise<Record<string, unknown>> {
  const machineField = ctx.machine ? { machine: ctx.machine } : {}
  const pickBot = (selector?: string) =>
    resolveBridgeBot({
      botsEnabled: ctx.botsEnabled,
      listBots: ctx.listBots,
      defaultBotSelector: ctx.defaultBotSelector,
      selector
    })

  if (parsed.kind === 'ping') {
    return {
      ok: true,
      connector: ctx.connector,
      ...machineField,
      status: 'done',
      steps: [],
      summary: 'pong',
      bots_enabled: ctx.botsEnabled(),
      bots: ctx.listBots().map((b) => ({
        id: b.id,
        name: b.name,
        agent: b.agent,
        paused: Boolean(b.paused)
      }))
    }
  }
  if (parsed.kind === 'whoami') {
    const bots = ctx.listBots()
    const detailedBots = await Promise.all(
      bots.map(async (b) => {
        const lanes = ctx.listLanes ? await ctx.listLanes(b).catch(() => []) : []
        return {
          id: b.id,
          name: b.name,
          agent: b.agent,
          paused: Boolean(b.paused),
          lanes: lanes
            .filter((entry) => entry.state === 'active')
            .map((entry) => summarizeBridgeLane(entry))
        }
      })
    )
    const defaultPick = pickBot()
    return {
      ok: true,
      connector: ctx.connector,
      ...machineField,
      status: 'done',
      bots_enabled: ctx.botsEnabled(),
      default_bot: defaultPick.bot ? { id: defaultPick.bot.id, name: defaultPick.bot.name } : null,
      bots: detailedBots
    }
  }
  if (parsed.kind === 'list_bots') {
    const defaultPick = pickBot()
    const roster = ctx.roster ? await ctx.roster().catch(() => null) : null
    const bots =
      roster?.map((e) => ({
        id: e.id,
        name: e.name,
        agent: e.agent,
        paused: Boolean(e.paused),
        specialty: e.specialty ?? null
      })) ??
      ctx.listBots().map((b) => ({
        id: b.id,
        name: b.name,
        agent: b.agent,
        paused: Boolean(b.paused)
      }))
    return {
      ok: true,
      connector: ctx.connector,
      ...machineField,
      status: 'done',
      bots_enabled: ctx.botsEnabled(),
      default_bot: defaultPick.bot ? { id: defaultPick.bot.id, name: defaultPick.bot.name } : null,
      bots
    }
  }
  if (parsed.kind === 'list_lanes') {
    const resolved = pickBot(parsed.botSelector)
    if (!resolved.bot) {
      return {
        ok: false,
        connector: ctx.connector,
        ...machineField,
        error: resolved.error ?? 'bot_not_found'
      }
    }
    const lanes = ctx.listLanes ? await ctx.listLanes(resolved.bot).catch(() => []) : []
    return {
      ok: true,
      connector: ctx.connector,
      ...machineField,
      status: 'done',
      bot: { id: resolved.bot.id, name: resolved.bot.name, agent: resolved.bot.agent },
      lanes: lanes.map((entry) => summarizeBridgeLane(entry))
    }
  }
  if (parsed.kind === 'list_items') {
    const resolved = pickBot(parsed.botSelector)
    if (!resolved.bot) {
      return {
        ok: false,
        connector: ctx.connector,
        ...machineField,
        error: resolved.error ?? 'bot_not_found'
      }
    }
    if (!ctx.items) {
      return { ok: false, connector: ctx.connector, ...machineField, error: 'items_unavailable' }
    }
    let laneId: string | undefined
    let laneSummary: Record<string, unknown> | undefined
    if (parsed.laneSelector) {
      const lanes = ctx.listLanes ? await ctx.listLanes(resolved.bot).catch(() => []) : []
      const lanePick = resolveBridgeLane(lanes, parsed.laneSelector)
      if (!lanePick.lane) {
        return {
          ok: false,
          connector: ctx.connector,
          ...machineField,
          error: lanePick.error ?? 'lane_not_found'
        }
      }
      laneId = lanePick.lane.id
      laneSummary = summarizeBridgeLane(lanePick.lane)
    }
    const result = await ctx.items.listItems({
      bot: resolved.bot,
      laneId,
      statuses: normalizeBridgeItemStatuses(parsed.statuses),
      limit: parsed.limit ?? 30
    })
    return {
      ok: true,
      connector: ctx.connector,
      ...machineField,
      status: 'done',
      bot: { id: resolved.bot.id, name: resolved.bot.name },
      ...(laneSummary ? { lane: laneSummary } : {}),
      total: result.total,
      counts: result.counts,
      items: result.items.map((item) => summarizeBridgeItem(item))
    }
  }
  const resolved = pickBot(parsed.botSelector)
  if (!resolved.bot) {
    return {
      ok: false,
      connector: ctx.connector,
      ...machineField,
      error: resolved.error ?? 'bot_not_found'
    }
  }
  if (!ctx.items) {
    return { ok: false, connector: ctx.connector, ...machineField, error: 'items_unavailable' }
  }
  const detail = await ctx.items.getItem({
    bot: resolved.bot,
    selector: parsed.itemSelector,
    eventsLimit: parsed.eventsLimit ?? 15
  })
  if (!detail) {
    return {
      ok: false,
      connector: ctx.connector,
      ...machineField,
      error: `item_not_found:${parsed.itemSelector}`
    }
  }
  return {
    ok: true,
    connector: ctx.connector,
    ...machineField,
    status: 'done',
    item: formatDetailedBridgeItem(detail.item, detail.events)
  }
}
