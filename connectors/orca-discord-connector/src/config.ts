import type { HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { record, text } from './messages.ts'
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
export const cardStyleOf = (value: unknown): CardStyle => (value === 'v2' ? 'v2' : 'classic')
export const TOPIC_AGENTS = [
  'claude',
  'codex',
  'antigravity',
  'grok',
  'opencode',
  'omp',
  'pi',
  'cursor',
  'hermes',
  'copilot',
  'opencode2',
  'kimi',
  'kiro',
  'aug',
  'goose',
  'kilo',
  'mimo-code',
  'gemini',
  'droid',
  'qwen-code',
  'cline',
  'devin',
  'codebuddy',
  'dsh',
  'qoder-cn'
] as const
export type TopicAgent = (typeof TOPIC_AGENTS)[number]
const topicAgents: ReadonlySet<string> = new Set(TOPIC_AGENTS)
export const TOPIC_EFFORTS = [
  'none',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent'
] as const
export type TopicEffort = (typeof TOPIC_EFFORTS)[number]
const topicEfforts: ReadonlySet<string> = new Set(TOPIC_EFFORTS)
const TOPIC_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]*$/
export const topicAgentOf = (value: unknown): TopicAgent | '' => {
  const s = text(value).trim()
  return topicAgents.has(s) ? (s as TopicAgent) : ''
}
export const topicModelOf = (value: unknown) => {
  const s = text(value).trim()
  return s && s.length <= 128 && TOPIC_MODEL_PATTERN.test(s) ? s : ''
}
export const topicEffortOf = (value: unknown): TopicEffort | '' => {
  const s = text(value).trim().toLowerCase()
  return topicEfforts.has(s) ? (s as TopicEffort) : ''
}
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
export type Config = {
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
  defaultTopicAgent: string
  defaultTopicModel: string
  defaultTopicEffort: string
}
export class Problem extends Error {}
export function configOf(value: unknown): Config {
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
  const defaultTopicAgent = text(c.defaultTopicAgent).trim()
  const defaultTopicModel = text(c.defaultTopicModel).trim()
  const defaultTopicEffort = text(c.defaultTopicEffort).trim().toLowerCase()
  if (
    !snowflake(guildId) ||
    !snowflake(forumId) ||
    !ownerIds.length ||
    ownerIds.length > 20 ||
    !ownerIds.every(snowflake) ||
    watchedChannelIds.length > 50 ||
    !watchedChannelIds.every(snowflake) ||
    !/^[\p{L}\p{N}_-]{0,128}$/u.test(lane)
  ) {
    throw new Problem('Check Guild, Forum, owner IDs, watched channels and Lane.')
  }
  if (
    (defaultTopicAgent && !topicAgents.has(defaultTopicAgent)) ||
    (defaultTopicModel && !topicModelOf(defaultTopicModel)) ||
    (defaultTopicEffort && !topicEfforts.has(defaultTopicEffort))
  ) {
    throw new Problem('Check the default topic agent, model and effort.')
  }
  return {
    guildId,
    forumId,
    ownerIds,
    defaultInboundLaneId: lane,
    enabled: c.enabled !== false,
    allowWrites: c.allowWrites === true,
    watchedChannelIds,
    watchedIncludeBots: c.watchedIncludeBots !== false,
    streamProgress: streamProgressOf(c.streamProgress),
    // Classic stays implicit so existing configs keep their revision and do not reconnect.
    ...(cardStyleOf(c.cardStyle) === 'v2' ? { cardStyle: 'v2' as const } : {}),
    defaultTopicAgent,
    defaultTopicModel,
    defaultTopicEffort
  }
}
export function topicOverrides(config: Config): {
  agentOverride?: TopicAgent
  model?: string
  effort?: TopicEffort
} {
  const agent = topicAgentOf(config.defaultTopicAgent)
  const model = topicModelOf(config.defaultTopicModel)
  const effort = topicEffortOf(config.defaultTopicEffort)
  return {
    ...(agent ? { agentOverride: agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {})
  }
}
export function routing(body: string, lanes: Record<string, unknown>[], fallback: string) {
  const match = /^\s*(?:\[([^\]\n]+)\]|#([^\s#]+))(?=\s|$)\s*/.exec(body)
  const name = (match?.[1] || match?.[2] || fallback).trim().toLowerCase()
  if (!name) {
    return { body, laneId: undefined, agent: 'codex' }
  }
  const lane = lanes.find(
    (l) =>
      l.state === 'active' && [l.id, l.slug, l.name].some((n) => text(n).toLowerCase() === name)
  )
  if (!lane || !text(lane.id)) {
    throw new Problem('Unknown or archived Lane.')
  }
  return {
    body: body.slice(match?.[0].length ?? 0).trim() || '[empty message]',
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
