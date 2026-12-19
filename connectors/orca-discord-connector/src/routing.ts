import { record, text } from './messages.ts'

export const validLane = (lane: string) => /^[\p{L}\p{N}_-]{0,128}$/u.test(lane)

export function watchedChannelLanesOf(
  value: unknown,
  watched: Set<string>,
  isSnowflake: (id: string) => boolean,
  onInvalid: () => never
) {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    onInvalid()
  }
  const entries: [string, string][] = []
  for (const [rawChannel, rawLane] of Object.entries(record(value))) {
    const channelId = rawChannel.trim()
    if (!isSnowflake(channelId) || (rawLane != null && typeof rawLane !== 'string')) {
      onInvalid()
    }
    const laneId = text(rawLane).trim()
    if (!validLane(laneId)) {
      onInvalid()
    }
    if (laneId && watched.has(channelId)) {
      entries.push([channelId, laneId])
    }
  }
  if (!entries.length) {
    return undefined
  }
  entries.sort(([a], [b]) => a.localeCompare(b))
  return Object.fromEntries(entries)
}

export function watchedChannelLaneOf(
  config: { watchedChannelIds: string[]; watchedChannelLanes?: Record<string, string> },
  channelId: string | null | undefined
) {
  if (!channelId || !config.watchedChannelIds.includes(channelId)) {
    return ''
  }
  return text(config.watchedChannelLanes?.[channelId]).trim()
}

export function activeOwnerLane(lane: Record<string, unknown>) {
  return (
    lane.state === 'active' &&
    !!text(lane.id) &&
    (lane.homeOf === undefined || lane.homeOf === 'owner')
  )
}

function findActiveLane(lanes: Record<string, unknown>[], target: string) {
  const name = target.trim().toLowerCase()
  if (!name) {
    return undefined
  }
  const active = lanes.filter(activeOwnerLane)
  return (
    active.find((l) => text(l.id).toLowerCase() === name) ??
    active.find((l) => [l.slug, l.name].some((n) => text(n).toLowerCase() === name))
  )
}

export function routeInbound(
  body: string,
  lanes: Record<string, unknown>[],
  fallback: string,
  channelFallback: string,
  onUnknown: () => never
): { body: string; laneId: string | undefined; agent: string; fallbackFrom?: string } {
  const match = /^\s*(?:\[([^\]\n]+)\]|#([^\s#]+))(?=\s|$)\s*/.exec(body)
  const explicit = (match?.[1] || match?.[2] || '').trim()
  if (explicit) {
    const lane = findActiveLane(lanes, explicit)
    if (!lane || !text(lane.id)) {
      onUnknown()
    }
    return {
      body: body.slice(match?.[0].length ?? 0).trim(),
      laneId: text(lane.id),
      agent: text(record(lane.defaults).agent) || 'codex'
    }
  }
  const preferred = channelFallback.trim()
  if (preferred) {
    const lane = findActiveLane(lanes, preferred)
    if (lane && text(lane.id)) {
      return {
        body: body.trim(),
        laneId: text(lane.id),
        agent: text(record(lane.defaults).agent) || 'codex'
      }
    }
    // Fall back safely when a watched-channel Lane is archived or deleted.
    const defaultLane = fallback.trim() ? findActiveLane(lanes, fallback) : undefined
    if (defaultLane && text(defaultLane.id)) {
      return {
        body: body.trim(),
        laneId: text(defaultLane.id),
        agent: text(record(defaultLane.defaults).agent) || 'codex',
        fallbackFrom: preferred
      }
    }
    return { body, laneId: undefined, agent: 'codex', fallbackFrom: preferred }
  }
  const defaultTarget = fallback.trim()
  if (!defaultTarget) {
    return { body, laneId: undefined, agent: 'codex' }
  }
  const lane = findActiveLane(lanes, defaultTarget)
  if (!lane || !text(lane.id)) {
    onUnknown()
  }
  return {
    body: body.trim(),
    laneId: text(lane.id),
    agent: text(record(lane.defaults).agent) || 'codex'
  }
}
