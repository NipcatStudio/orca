export type OutboundSync = {
  defaultSync?: boolean
  enabledLanesByBot?: Record<string, string[]>
  enabledHomeByBot?: Record<string, boolean>
}

export type SyncOverride = 'on' | 'off' | 'inherit'

export function resolveItemSyncPolicy(
  item: { ownerBotId: string; laneId?: string | null },
  policy: OutboundSync | undefined,
  hasExistingTopic: boolean,
  override: SyncOverride = 'inherit'
) {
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
  const lanes = policy?.enabledLanesByBot?.[ownerBotId]
  const allowed = laneId
    ? Array.isArray(lanes) && lanes.includes(laneId)
    : policy?.enabledHomeByBot?.[ownerBotId] === true
  if (allowed || policy?.defaultSync === true) {
    return { enabled: true, reason: laneId ? 'lane_enabled' : 'home_enabled', override } as const
  }
  return { enabled: false, reason: 'default_off', override } as const
}
