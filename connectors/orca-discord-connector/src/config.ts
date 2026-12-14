import type { HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { record, text } from './messages.ts'
import { hash } from './media.ts'
export type Host = OrcaWorkerApi['host']
export type Item = HostResult<'channel.botItems.list'>['items'][number]
export type ItemEvent = HostResult<'channel.botItems.events'>['events'][number]
export const source = 'discord-bot'
export const ref = (id: string) => `discord:msg:${id}`
export const snowflake = (id: string) => /^\d{16,20}$/.test(id)
export const keyFor = (bot: string) => `bot.${hash(bot).slice(0, 32)}`
export type StreamProgress = 'off' | 'status' | 'thinking'
export const streamProgressOf = (value: unknown): StreamProgress =>
  value === 'off' || value === 'thinking' || value === 'status' ? value : 'status'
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
  return {
    guildId,
    forumId,
    ownerIds,
    defaultInboundLaneId: lane,
    enabled: c.enabled !== false,
    allowWrites: c.allowWrites === true,
    watchedChannelIds,
    watchedIncludeBots: c.watchedIncludeBots !== false,
    streamProgress: streamProgressOf(c.streamProgress)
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
