import { topicAgentOf, topicEffortOf, topicModelOf } from './topic-defaults.ts'
import type { HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { record, text } from './messages.ts'
import type { OutboundSync } from './sync-policy.ts'
import { hash } from './media.ts'
export type Host = OrcaWorkerApi['host']
export type Item = HostResult<'channel.botItems.list'>['items'][number]
export type ItemEvent = HostResult<'channel.botItems.events'>['events'][number]
export const source = 'discord-bot'
export function laneNameOf(item: Item, lane?: string | readonly Record<string, unknown>[] | null) {
  if (typeof lane === 'string' && lane.trim()) {
    return lane.trim()
  }
  const id = text(record(item).laneId)
  if (id && Array.isArray(lane)) {
    const found = lane
      .map(record)
      .find((entry) => [entry.id, entry.slug, entry.name].some((name) => text(name) === id))
    if (found) {
      return text(found.name) || text(found.slug) || text(found.id)
    }
  }
  return text(record(item).laneName)
}
export const ref = (id: string) => `discord:msg:${id}`
export const snowflake = (id: string) => /^\d{16,20}$/.test(id)
export const keyFor = (bot: string) => `bot.${hash(bot).slice(0, 32)}`
export type StreamProgress = 'off' | 'status' | 'thinking'
export const streamProgressOf = (value: unknown): StreamProgress =>
  value === 'off' || value === 'thinking' || value === 'status' ? value : 'status'
export type CardStyle = 'classic' | 'v2'
export const cardStyleOf = (value: unknown): CardStyle => (value === 'classic' ? 'classic' : 'v2')
export type PreviousAccount = {
  revision: string
  stopped: boolean
  lastError: string | undefined
  api: { client: { isReady(): boolean } }
}
export const reconnectNeeded = (previous: PreviousAccount | undefined, revision: string) =>
  !previous ||
  previous.revision !== revision ||
  previous.stopped ||
  (!previous.api.client.isReady() && !!previous.lastError)
export const seamWatch = (minor: number, configs: Pick<Config, 'streamProgress'>[]) => {
  const live = configs.some((c) => c.streamProgress !== 'off')
  if (minor < 13 || !live) {
    return { source }
  }
  return {
    source,
    progress: configs.some((c) => c.streamProgress === 'thinking')
      ? ('thinking' as const)
      : ('status' as const)
  }
}
export const validLane = (lane: string) => /^[\p{L}\p{N}_-]{0,128}$/u.test(lane)
export type ForumBinding = { botId: string; forumChannelId: string; defaultInboundLaneId?: string }
export function outboundSyncOf(value: unknown, bots?: Set<string>): OutboundSync {
  const raw = record(value)
  const known = (id: string) =>
    !!id.trim() && id.length <= 128 && id === id.trim() && (!bots || bots.has(id))
  const enabledLanesByBot = Object.fromEntries(
    Object.entries(record(raw.enabledLanesByBot)).flatMap(([id, lanes]) => {
      if (!known(id) || !Array.isArray(lanes)) {
        return []
      }
      const ids = [...new Set(lanes.map((v) => text(v).trim()).filter((v) => v && validLane(v)))]
      return ids.length ? [[id, ids]] : []
    })
  )
  const enabledHomeByBot = Object.fromEntries(
    Object.entries(record(raw.enabledHomeByBot)).flatMap(([id, enabled]) =>
      known(id) && enabled === true ? [[id, true]] : []
    )
  )
  return { defaultSync: raw.defaultSync === true, enabledLanesByBot, enabledHomeByBot }
}
export type Config = {
  outboundSync?: OutboundSync
  forumBindings?: ForumBinding[]
  guildId: string
  forumId: string
  ownerIds: string[]
  defaultInboundLaneId: string
  enabled: boolean
  allowWrites: boolean
  watchedChannelIds: string[]
  watchedIncludeBots: boolean
  streamProgress: StreamProgress
  cardStyle?: CardStyle
  // Legacy topic defaults stay inert so stored configs keep their revision and do not reconnect.
  defaultTopicAgent: string
  defaultTopicModel: string
  defaultTopicEffort: string
}
export class Problem extends Error {}
export function configOf(value: unknown, primaryId = ''): Config {
  const c = record(value)
  const guildId = text(c.guildId).trim(),
    forumId = text(c.forumId).trim()
  const ownerIds = Array.isArray(c.ownerIds)
    ? [...new Set(c.ownerIds.map((x) => text(x).trim()))]
    : []
  const watchedChannelIds = Array.isArray(c.watchedChannelIds)
    ? [...new Set(c.watchedChannelIds.map((x) => text(x).trim()).filter(Boolean))]
    : []
  const lane = text(c.defaultInboundLaneId).trim()
  const defaultTopicAgent = topicAgentOf(c.defaultTopicAgent)
  const defaultTopicModel = topicModelOf(c.defaultTopicModel)
  const defaultTopicEffort = topicEffortOf(c.defaultTopicEffort)
  if (
    !snowflake(guildId) ||
    !snowflake(forumId) ||
    !ownerIds.length ||
    ownerIds.length > 20 ||
    !ownerIds.every(snowflake) ||
    watchedChannelIds.length > 50 ||
    !watchedChannelIds.every(snowflake) ||
    !validLane(lane)
  ) {
    throw new Problem('Check Guild, Forum, owner IDs, watched channels and Lane.')
  }
  const bots = new Set([primaryId])
  const forums = new Set([forumId])
  if (c.forumBindings !== undefined && !Array.isArray(c.forumBindings)) {
    throw new Problem('Invalid forum bindings.')
  }
  const forumBindings = c.forumBindings?.map((entry: unknown) => {
    const botId = text(record(entry).botId).trim(),
      forumChannelId = text(record(entry).forumChannelId).trim()
    const rawLane = record(entry).defaultInboundLaneId
    const defaultInboundLaneId = text(rawLane).trim()
    if (
      !botId ||
      botId.length > 128 ||
      !snowflake(forumChannelId) ||
      (rawLane != null && typeof rawLane !== 'string') ||
      !validLane(defaultInboundLaneId)
    ) {
      throw new Problem('Invalid forum bindings.')
    }
    if (bots.has(botId) || forums.has(forumChannelId)) {
      throw new Problem('Each Bot and forum can only be linked once.')
    }
    bots.add(botId)
    forums.add(forumChannelId)
    return { botId, forumChannelId, ...(defaultInboundLaneId ? { defaultInboundLaneId } : {}) }
  })
  return {
    outboundSync: outboundSyncOf(c.outboundSync, primaryId ? bots : undefined),
    ...(forumBindings?.length ? { forumBindings } : {}),
    guildId,
    forumId,
    ownerIds,
    defaultInboundLaneId: lane,
    enabled: c.enabled !== false,
    allowWrites: c.allowWrites === true,
    watchedChannelIds,
    watchedIncludeBots: c.watchedIncludeBots !== false,
    streamProgress: streamProgressOf(c.streamProgress),
    // Leave the default implicit so existing configs keep their revision and do not reconnect.
    ...(c.cardStyle === 'v2'
      ? { cardStyle: 'v2' as const }
      : c.cardStyle === 'classic'
        ? { cardStyle: 'classic' as const }
        : {}),
    defaultTopicAgent,
    defaultTopicModel,
    defaultTopicEffort
  }
}
export function activeOwnerLane(lane: Record<string, unknown>) {
  return (
    lane.state === 'active' &&
    !!text(lane.id) &&
    (lane.homeOf === undefined || lane.homeOf === 'owner')
  )
}
export function routing(body: string, lanes: Record<string, unknown>[], fallback: string) {
  const match = /^\s*(?:\[([^\]\n]+)\]|#([^\s#]+))(?=\s|$)\s*/.exec(body)
  const name = (match?.[1] || match?.[2] || fallback).trim().toLowerCase()
  if (!name) {
    return { body, laneId: undefined, agent: 'codex' }
  }
  const active = lanes.filter(activeOwnerLane)
  const lane =
    active.find((l) => text(l.id).toLowerCase() === name) ??
    active.find((l) => [l.slug, l.name].some((n) => text(n).toLowerCase() === name))
  if (!lane || !text(lane.id)) {
    throw new Problem('Unknown or archived Lane.')
  }
  return {
    body: body.slice(match?.[0].length ?? 0).trim(),
    laneId: text(lane.id),
    agent: text(record(lane.defaults).agent) || 'codex'
  }
}
export function admit(
  author: { id: string; bot: boolean },
  webhook: unknown,
  self: string,
  owners: string[]
) {
  return !author.bot && !webhook && author.id !== self && owners.includes(author.id)
}
export function admitWatched(
  author: { id: string; bot: boolean },
  webhook: unknown,
  self: string,
  owners: string[],
  includeBots: boolean
): 'owner' | 'external' | null {
  if (author.id === self) {
    return null
  }
  if (!author.bot && !webhook && owners.includes(author.id)) {
    return 'owner'
  }
  if ((author.bot || !!webhook) && includeBots) {
    return 'external'
  }
  return null
}
export class Limiter {
  events: number[] = []
  take(now = Date.now()) {
    this.events = this.events.filter((t) => t > now - 60000)
    if (this.events.length >= 30) {
      throw new Problem('Inbound rate limit reached.')
    }
    this.events.push(now)
  }
}
export function diagnostic(action: string, e: unknown) {
  const raw = record(e)
  const status = typeof raw.status === 'number' ? raw.status : null
  const code = typeof raw.code === 'number' ? raw.code : undefined
  const permanent =
    e instanceof Problem ||
    e instanceof RangeError ||
    !!(status && status >= 400 && status < 500 && status !== 429 && status !== 408)
  const reason =
    e instanceof Problem
      ? e.message
      : e instanceof RangeError
        ? 'File or message exceeds limits.'
        : code === 50001 || code === 50013
          ? 'Check ViewChannel and forum permissions.'
          : status === 401
            ? 'Check Bot Token.'
            : 'Check the connection and permissions.'
  return {
    ok: false as const,
    error: `${action}: ${permanent ? 'permanent' : 'retryable'} ${status ?? ''} ${code ?? ''} ${reason}`,
    status,
    permanent
  }
}
export class Serial {
  tail = Promise.resolve()
  run<T>(action: () => Promise<T>) {
    const result = this.tail.then(action)
    this.tail = result.then(
      () => {},
      () => {}
    )
    return result
  }
}
