import { activeOwnerLane, type Host, type Item } from './config.ts'
import { text } from './messages.ts'

export type OutboundSync = {
  defaultSync?: boolean
  enabledLanesByBot?: Record<string, string[]>
  enabledHomeByBot?: Record<string, boolean>
}

export type SyncOverride = 'on' | 'off' | 'inherit'

export type SyncLane = { id: string; name: string; slug: string; externalSyncDefault?: boolean }

function syncLane(lane: Record<string, unknown>): SyncLane {
  return {
    id: text(lane.id),
    slug: text(lane.slug),
    name: text(lane.name) || text(lane.slug) || text(lane.id),
    ...(lane.externalSyncDefault === true ? { externalSyncDefault: true } : {})
  }
}

export async function syncLanes(host: Host, botId: string) {
  const { lanes } = await host.call('channel.botItems.lanes', { botId })
  const byId = new Map<string, SyncLane>()
  const active: SyncLane[] = []
  for (const raw of lanes) {
    const lane = syncLane(raw)
    byId.set(lane.id, lane)
    if (activeOwnerLane(raw)) {
      active.push(lane)
    }
  }
  return { byId, active }
}

export function resolveItemSyncPolicy(
  item: Pick<Item, 'ownerBotId' | 'laneId' | 'externalSync'>,
  policy: OutboundSync | undefined,
  hasExistingTopic: boolean,
  legacyOverride: SyncOverride = 'inherit',
  lanesById?: ReadonlyMap<string, SyncLane>
) {
  const override =
    item.externalSync && item.externalSync !== 'inherit' ? item.externalSync : legacyOverride
  if (override === 'on') {
    return { enabled: true, reason: 'override_on', override } as const
  }
  if (override === 'off') {
    return { enabled: false, reason: 'override_off', override } as const
  }
  if (hasExistingTopic) {
    return { enabled: true, reason: 'existing_topic', override } as const
  }
  const { ownerBotId, laneId } = item
  // A null lane has no core default, even when the Bot has a Home lane.
  const lane = laneId ? lanesById?.get(laneId) : undefined
  if (lane?.externalSyncDefault) {
    return {
      enabled: true,
      reason: lane.slug === 'home' ? 'home_enabled' : 'lane_enabled',
      override
    } as const
  }
  const lanes = policy?.enabledLanesByBot?.[ownerBotId]
  const allowed = laneId
    ? Array.isArray(lanes) && lanes.includes(laneId)
    : policy?.enabledHomeByBot?.[ownerBotId] === true
  if (allowed || policy?.defaultSync === true) {
    return {
      enabled: true,
      reason: laneId ? 'lane_enabled' : 'home_enabled',
      override,
      pluginDefault: true
    } as const
  }
  return { enabled: false, reason: 'default_off', override } as const
}
