import type { OrcaWorkerApi } from 'orca/worker'
import {
  cardStyleOf,
  keyFor,
  outboundSyncOf,
  snowflake,
  streamProgressOf,
  validLane,
  type CardStyle,
  type ForumBinding,
  type StreamProgress
} from './config.ts'
import { syncLanes } from './sync-policy.ts'
import { hash } from './media.ts'
import { record, text } from './messages.ts'

export const draftKeyFor = (bot: string) => `draft.${hash(bot).slice(0, 32)}`

export type DraftInspection = {
  bot: { id: string; username: string; globalName: string | null; discriminator: string }
  applicationId: string
  messageContentIntent: boolean
  inviteUrl: string
  invitePermissions: string
  owners: { id: string; username: string; globalName: string | null; label: string }[]
  guilds: { id: string; name: string; icon: string | null }[]
}

export type Draft = {
  outboundSync?: ReturnType<typeof outboundSyncOf>
  forumBindings?: ForumBinding[]
  guildId: string
  forumId: string
  watchedChannelIds: string[]
  watchedChannelLanes?: Record<string, string>
  watchedIncludeBots: boolean
  ownerIds: string[]
  extraOwners: string
  defaultInboundLaneId: string
  enabled: boolean
  allowWrites: boolean
  streamProgress: StreamProgress
  cardStyle: CardStyle
  inspection: DraftInspection | null
}

function snowflakeList(value: unknown, limit: number) {
  if (!Array.isArray(value)) {
    return []
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const s = text(item).trim()
    if (snowflake(s) && !seen.has(s)) {
      seen.add(s)
      out.push(s)
      if (out.length >= limit) {
        break
      }
    }
  }
  return out
}

function sanitizeInspection(value: unknown): DraftInspection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const raw = record(value)
  const bot = record(raw.bot)
  const botId = text(bot.id)
  const username = text(bot.username).slice(0, 100)
  const applicationId = text(raw.applicationId)
  const inviteUrl = text(raw.inviteUrl)
  if (
    !snowflake(botId) ||
    !username ||
    !snowflake(applicationId) ||
    !inviteUrl.startsWith('https://discord.com/oauth2/authorize?')
  ) {
    return null
  }
  const owners = Array.isArray(raw.owners)
    ? raw.owners
        .slice(0, 50)
        .map(record)
        .filter((o) => snowflake(text(o.id)))
        .map((o) => ({
          id: text(o.id),
          username: text(o.username).slice(0, 100),
          globalName: text(o.globalName).slice(0, 100) || null,
          label: text(o.label).slice(0, 200) || text(o.id)
        }))
    : []
  const guilds = Array.isArray(raw.guilds)
    ? raw.guilds
        .slice(0, 500)
        .map(record)
        .filter((g) => snowflake(text(g.id)))
        .map((g) => ({
          id: text(g.id),
          name: text(g.name).slice(0, 120) || text(g.id),
          icon: text(g.icon).slice(0, 128) || null
        }))
    : []
  return {
    bot: {
      id: botId,
      username,
      globalName: text(bot.globalName).slice(0, 100) || null,
      discriminator: text(bot.discriminator).slice(0, 10)
    },
    applicationId,
    messageContentIntent: raw.messageContentIntent === true,
    inviteUrl: inviteUrl.slice(0, 256),
    invitePermissions: /^\d{1,30}$/.test(text(raw.invitePermissions))
      ? text(raw.invitePermissions)
      : '',
    owners,
    guilds
  }
}

function watchedChannelLanesDraft(value: unknown, watched: Set<string>) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const entries: [string, string][] = []
  for (const [rawChannel, rawLane] of Object.entries(record(value))) {
    const channelId = rawChannel.trim()
    const laneId = text(rawLane).trim()
    if (snowflake(channelId) && watched.has(channelId) && laneId && validLane(laneId)) {
      entries.push([channelId, laneId])
    }
  }
  if (!entries.length) {
    return undefined
  }
  entries.sort(([a], [b]) => a.localeCompare(b))
  return Object.fromEntries(entries)
}

export function sanitizeDraft(value: unknown): Draft | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const c = record(value)
  const guildId = text(c.guildId).trim()
  const forumId = text(c.forumId).trim()
  const lane = text(c.defaultInboundLaneId).trim()
  const extraList = snowflakeList(text(c.extraOwners).split(/[\s,]+/), 20)
  const watchedChannelIds = snowflakeList(c.watchedChannelIds, 50)
  const watchedChannelLanes = watchedChannelLanesDraft(
    c.watchedChannelLanes,
    new Set(watchedChannelIds)
  )
  return {
    ...(c.outboundSync ? { outboundSync: outboundSyncOf(c.outboundSync) } : {}),
    ...(Array.isArray(c.forumBindings)
      ? {
          forumBindings: c.forumBindings
            .slice(0, 255)
            .map(record)
            .map((row) => {
              const defaultInboundLaneId = text(row.defaultInboundLaneId).trim()
              return {
                botId: text(row.botId).trim().slice(0, 128),
                ...(defaultInboundLaneId && validLane(defaultInboundLaneId)
                  ? { defaultInboundLaneId }
                  : {}),
                forumChannelId: snowflake(text(row.forumChannelId)) ? text(row.forumChannelId) : ''
              }
            })
        }
      : {}),
    guildId: snowflake(guildId) ? guildId : '',
    forumId: snowflake(forumId) ? forumId : '',
    watchedChannelIds,
    ...(watchedChannelLanes ? { watchedChannelLanes } : {}),
    watchedIncludeBots: c.watchedIncludeBots !== false,
    ownerIds: snowflakeList(c.ownerIds, 20),
    extraOwners: extraList.join(', '),
    defaultInboundLaneId: validLane(lane) ? lane : '',
    enabled: c.enabled !== false,
    allowWrites: c.allowWrites === true,
    streamProgress: streamProgressOf(c.streamProgress),
    cardStyle: cardStyleOf(c.cardStyle),
    inspection: sanitizeInspection(c.inspection)
  }
}

export async function readBotExtras(orca: OrcaWorkerApi, botId: string) {
  const hasToken = await orca.secrets
    .get(keyFor(botId))
    .then((v) => !!v?.trim())
    .catch(() => false)
  const lanes = await syncLanes(orca.host, botId)
    .then((result) => result.active)
    .catch(() => [])
  const draft = await orca.storage
    .get(draftKeyFor(botId))
    .then(sanitizeDraft)
    .catch(() => null)
  return { hasToken, lanes, draft }
}

export async function writeDraft(orca: OrcaWorkerApi, botId: string, raw: unknown) {
  const draft = sanitizeDraft(raw)
  await (draft
    ? orca.storage.set(draftKeyFor(botId), draft)
    : orca.storage.delete(draftKeyFor(botId)))
}
