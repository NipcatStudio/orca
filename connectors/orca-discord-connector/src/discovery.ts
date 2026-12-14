import { ChannelType, PermissionFlagsBits as Perm } from 'discord.js'
import { Problem, snowflake } from './config.ts'
import { statuses, statusTagList, statusTagNames } from './discord.ts'
import { record, text } from './messages.ts'

const API_BASE = 'https://discord.com/api/v10'
const MAX_FORUM_TAGS = 20
const MAX_GUILD_PAGES = 10

export const requiredPermissions = {
  ViewChannel: Perm.ViewChannel,
  ReadMessageHistory: Perm.ReadMessageHistory,
  SendMessages: Perm.SendMessages,
  SendMessagesInThreads: Perm.SendMessagesInThreads,
  ManageThreads: Perm.ManageThreads,
  EmbedLinks: Perm.EmbedLinks,
  AttachFiles: Perm.AttachFiles,
  AddReactions: Perm.AddReactions,
  ManageChannels: Perm.ManageChannels
} as const

export type RequiredPermission = keyof typeof requiredPermissions
export const invitePermissionBits = Object.values(requiredPermissions).reduce((s, b) => s | b, 0n)

const HTTP_ERRORS: Record<number, string> = {
  401: 'Invalid Bot Token. Check or reset it in Discord.',
  403: 'Access denied. Check the bot’s server permissions.',
  404: 'Server or bot not found. Refresh the server list.',
  429: 'Discord rate limit reached. Wait before retrying.'
}

const invalid = () => new Problem('Unexpected Discord response. Refresh and try again.')
const rows = (v: unknown) => {
  if (!Array.isArray(v)) {
    throw invalid()
  }
  return v.map(record)
}
const id = (v: unknown) => {
  const s = text(v)
  if (!snowflake(s)) {
    throw invalid()
  }
  return s
}
const bits = (v: unknown) => {
  const s = text(v)
  if (!/^\d{1,30}$/.test(s)) {
    throw invalid()
  }
  return BigInt(s)
}
function apiUrl(path: string) {
  if (!path.startsWith('/')) {
    throw invalid()
  }
  const url = new URL(API_BASE + path)
  if (url.origin !== 'https://discord.com' || !url.pathname.startsWith('/api/v10/')) {
    throw invalid()
  }
  return url.toString()
}

function discord(rawToken: string, signal?: AbortSignal) {
  const token = rawToken.trim()
  if (!token || /\s/.test(token) || token.length > 512) {
    throw new Problem('Enter a valid Bot Token.')
  }
  const timeout = AbortSignal.timeout(12000)
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
  return async (path: string) => {
    const url = apiUrl(path)
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bot ${token}` },
        signal: abort,
        redirect: 'error'
      })
      if (!res.ok) {
        void res.body?.cancel().catch(() => {})
        throw new Problem(HTTP_ERRORS[res.status] ?? 'Discord request failed. Try again later.')
      }
      const result: unknown = await res.json()
      if (JSON.stringify(result).includes(token)) {
        throw invalid()
      }
      return result
    } catch (e) {
      if (e instanceof Problem) {
        throw e
      }
      throw new Problem(
        abort.aborted
          ? 'Discord request timed out or was canceled.'
          : 'Cannot reach Discord. Check your connection and retry.'
      )
    }
  }
}

export async function inspectToken(token: string, signal?: AbortSignal) {
  const get = discord(token, signal)
  const [bot, app, first] = await Promise.all([
    get('/users/@me').then(record),
    get('/oauth2/applications/@me').then(record),
    get('/users/@me/guilds?limit=200').then(rows)
  ])
  if (bot.bot !== true || !text(bot.username)) {
    throw new Problem('Use a Discord bot account.')
  }
  const applicationId = id(app.id)
  const team = app.team ? record(app.team) : null
  const rawUsers = team
    ? (Array.isArray(team.members) ? rows(team.members) : [])
        .filter((m) => m.membership_state === 2 || m.membership_state === undefined)
        .map((m) => record(m.user))
    : app.owner
      ? [record(app.owner)]
      : []

  const seenOwners = new Set<string>()
  const owners: { id: string; username: string; globalName: string | null; label: string }[] = []
  for (const u of rawUsers) {
    const uid = text(u.id)
    if (!snowflake(uid) || u.bot || seenOwners.has(uid)) {
      continue
    }
    seenOwners.add(uid)
    const username = text(u.username)
    const globalName = text(u.global_name) || null
    const label =
      globalName && username ? `${globalName} (@${username})` : username ? `@${username}` : uid
    owners.push({ id: uid, username, globalName, label })
  }

  const guilds: { id: string; name: string; icon: string | null }[] = []
  const seenGuilds = new Set<string>()
  let page = first
  let after = 0n
  for (let i = 0; i < MAX_GUILD_PAGES; i++) {
    for (const g of page) {
      const gid = id(g.id)
      if (!seenGuilds.has(gid)) {
        seenGuilds.add(gid)
        guilds.push({ id: gid, name: text(g.name) || gid, icon: text(g.icon) || null })
      }
    }
    if (page.length < 200) {
      break
    }
    const cursor = BigInt(id(page.at(-1)?.id))
    if (cursor <= after) {
      throw invalid()
    }
    after = cursor
    page = rows(await get(`/users/@me/guilds?limit=200&after=${after}`))
  }
  guilds.sort(
    (a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id)
  )

  const flags = typeof app.flags === 'number' && Number.isFinite(app.flags) ? app.flags : 0
  return {
    bot: {
      id: id(bot.id),
      username: text(bot.username),
      globalName: text(bot.global_name) || null,
      discriminator: text(bot.discriminator)
    },
    applicationId,
    messageContentIntent: (flags & ((1 << 18) | (1 << 19))) !== 0,
    inviteUrl: `https://discord.com/oauth2/authorize?client_id=${applicationId}&permissions=${invitePermissionBits}&scope=bot`,
    invitePermissions: invitePermissionBits.toString(),
    owners,
    guilds
  }
}

type EvalCtx = {
  guildId: string
  botUserId: string
  guildBits: bigint
  everyoneCanView: boolean
  isAdministrator: boolean
  roleIds: Set<string>
}

function evaluateChannel(c: Record<string, unknown>, ctx: EvalCtx) {
  const overwrites = rows(c.permission_overwrites ?? [])
  const everyone = overwrites.find((o) => o.type === 0 && o.id === ctx.guildId)
  const denyView = !!(everyone && bits(everyone.deny) & Perm.ViewChannel)
  const allowView = !!(everyone && bits(everyone.allow) & Perm.ViewChannel)
  const isPrivateHint = denyView || (!ctx.everyoneCanView && !allowView)
  let effective = ctx.guildBits
  if (ctx.isAdministrator) {
    effective |= invitePermissionBits
  } else {
    if (everyone) {
      effective = (effective & ~bits(everyone.deny)) | bits(everyone.allow)
    }
    let roleDeny = 0n
    let roleAllow = 0n
    for (const o of overwrites) {
      if (o.type === 0 && ctx.roleIds.has(text(o.id))) {
        roleDeny |= bits(o.deny)
        roleAllow |= bits(o.allow)
      }
    }
    effective = (effective & ~roleDeny) | roleAllow
    const member = overwrites.find((o) => o.type === 1 && o.id === ctx.botUserId)
    if (member) {
      effective = (effective & ~bits(member.deny)) | bits(member.allow)
    }
    if (!(effective & Perm.ViewChannel)) {
      effective = 0n
    }
    if (!(effective & (Perm.SendMessages | Perm.SendMessagesInThreads))) {
      effective &= ~(Perm.EmbedLinks | Perm.AttachFiles)
    }
  }
  return { isPrivateHint, effective }
}

const byPosition = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  (Number(a.position) || 0) - (Number(b.position) || 0) || text(a.id).localeCompare(text(b.id))

export async function listForums(
  token: string,
  guildId: string,
  botUserId?: string,
  signal?: AbortSignal
) {
  if (!snowflake(guildId)) {
    throw new Problem('Select a Discord server first.')
  }
  if (botUserId !== undefined && botUserId !== '' && !snowflake(botUserId)) {
    throw new Problem('Verify the Bot Token first.')
  }
  const get = discord(token, signal)
  const resolvedBotUserId = botUserId ? botUserId : id(record(await get('/users/@me')).id)
  const base = `/guilds/${guildId}`
  const [channels, roles, member] = await Promise.all([
    get(`${base}/channels`).then(rows),
    get(`${base}/roles`).then(rows),
    get(`${base}/members/${resolvedBotUserId}`).then(record)
  ])
  if (!Array.isArray(member.roles)) {
    throw invalid()
  }
  const roleIds = new Set(member.roles.map(id))
  roleIds.delete(guildId)
  const everyone = roles.find((r) => r.id === guildId)
  const everyoneBits = bits(everyone?.permissions)
  let guildBits = everyoneBits
  for (const role of roles) {
    if (roleIds.has(text(role.id))) {
      guildBits |= bits(role.permissions)
    }
  }
  const isAdministrator = !!(guildBits & Perm.Administrator)
  const ctx: EvalCtx = {
    guildId,
    botUserId: resolvedBotUserId,
    guildBits,
    everyoneCanView: !!(everyoneBits & Perm.ViewChannel),
    isAdministrator,
    roleIds
  }

  const forums = channels
    .filter((c) => c.type === ChannelType.GuildForum)
    .sort(byPosition)
    .map((c) => {
      const { isPrivateHint, effective } = evaluateChannel(c, ctx)
      const tags = rows(c.available_tags ?? [])
      const missingTags = statuses.filter(
        (s) => !tags.some((t) => statusTagNames(s).includes(text(t.name)))
      )
      const permissions = Object.fromEntries(
        Object.entries(requiredPermissions).map(([name, bit]) => [name, !!(effective & bit)])
      ) as Record<RequiredPermission, boolean>
      return {
        id: id(c.id),
        name: text(c.name) || id(c.id),
        availableTagCount: tags.length,
        missingTags,
        tagRoomOk: tags.length + missingTags.length <= MAX_FORUM_TAGS,
        isPrivateHint,
        isAdministrator,
        permissions
      }
    })

  const textChannels = channels
    .filter((c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
    .sort(byPosition)
    .map((c) => {
      const { isPrivateHint, effective } = evaluateChannel(c, ctx)
      return {
        id: id(c.id),
        name: text(c.name) || id(c.id),
        type: Number(c.type),
        isPrivateHint,
        canView: !!(effective & Perm.ViewChannel)
      }
    })

  return {
    guildId,
    botUserId: resolvedBotUserId,
    forums,
    textChannels,
    requiredTags: statusTagList,
    maxTags: MAX_FORUM_TAGS
  }
}
