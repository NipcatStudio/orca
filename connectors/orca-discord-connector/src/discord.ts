import {
  Client,
  Routes,
  parseEmoji,
  ChannelType,
  GatewayIntentBits as Intents,
  MessageFlags,
  Partials,
  PermissionFlagsBits as Perm,
  type MessageCreateOptions,
  type MessageEditOptions,
  type ForumChannel
} from 'discord.js'
import { Problem, type Config } from './config.ts'
import { isV2 } from './card-format.ts'
import { formatLinks, type GuildChannels } from './format-links.ts'
import { quiet } from './markdown.ts'
import { hash } from './media.ts'
import { record } from './messages.ts'
import type { Root } from './root.ts'
import type { State } from './state.ts'
import type { Progress } from './progress.ts'
export type { Root } from './root.ts'
export const gone = (e: unknown) => {
  const raw = (e ?? {}) as { status?: unknown; code?: unknown }
  return raw.status === 404 || raw.code === 10008
}
export const statusTags = {
  planned: { name: '计划中', emoji: '⚪', aliases: ['planned', '已规划'] },
  in_progress: { name: '进行中', emoji: '🟡', aliases: ['in_progress', 'working'] },
  needs_you: { name: '待你决定', emoji: '🟠', aliases: ['needs_you', '待你拍板'] },
  waiting: { name: '等待中', emoji: '⏳', aliases: ['waiting'] },
  done: { name: '已完成', emoji: '✅', aliases: ['done'] },
  canceled: { name: '已取消', emoji: '🚫', aliases: ['canceled'] }
} as const
export type StatusKey = keyof typeof statusTags
export const statuses: StatusKey[] = [
  'planned',
  'in_progress',
  'needs_you',
  'waiting',
  'done',
  'canceled'
]
export const statusTagList = statuses.map((key) => {
  const { name, emoji } = statusTags[key]
  return { key, name, emoji }
})
export function statusTagNames(status: string) {
  const meta = statusTags[status as StatusKey]
  return meta ? [meta.name, ...meta.aliases] : [status]
}
const statusTagNamesAll = new Set(statuses.flatMap((s) => statusTagNames(s)))
export function gateway() {
  return new Client({
    intents: [
      Intents.Guilds,
      Intents.GuildMessages,
      Intents.DirectMessages,
      Intents.MessageContent
    ],
    partials: [Partials.Channel],
    allowedMentions: quiet
  })
}
function tagFor<T extends { name: string }>(tags: readonly T[], status: string): T | undefined {
  const names = statusTagNames(status)
  return tags.find((t) => names.includes(t.name))
}
// Plain-text root: Forum list, gallery and push previews all read the first message content.
const rootBody = (root: Root, channels?: GuildChannels) => {
  const linked = formatLinks(root.content, channels)
  return {
    content: linked.length <= 2000 ? linked : root.content,
    embeds: [],
    flags: MessageFlags.SuppressEmbeds as const
  }
}
export function canView(visible: boolean) {
  if (!visible) {
    throw new Problem('ViewChannel is missing for the configured forum.')
  }
}
export class Discord {
  client: Client
  config: Config
  state: State
  progress?: Progress
  onWarn?: (op: string, e: unknown) => void
  onInfo?: (message: string) => void
  constructor(config: Config, state: State, client = gateway()) {
    this.client = client
    this.config = config
    this.state = state
  }
  channelsFor(channel: string) {
    const c = this.client.channels.cache.get(channel)
    return c && !c.isDMBased() && c.guildId === this.config.guildId
      ? c.guild.channels.cache.values()
      : undefined
  }
  async forum() {
    const c = await this.client.channels.fetch(this.config.forumId)
    if (c?.type !== ChannelType.GuildForum || c.guildId !== this.config.guildId) {
      throw new Problem('Check Guild, Forum ID and ViewChannel.')
    }
    canView(c.viewable)
    return c
  }
  async tags(forum: ForumChannel) {
    const current = forum.availableTags
    const updates: {
      id: string
      name: string
      emoji: { id: null; name: string }
      moderated: boolean
    }[] = []
    const missing: { name: string; emoji: { id: null; name: string } }[] = []
    for (const status of statuses) {
      const meta = statusTags[status]
      const existing = tagFor(current, status)
      if (!existing) {
        missing.push({ name: meta.name, emoji: { id: null, name: meta.emoji } })
      } else if (existing.name !== meta.name || existing.emoji?.name !== meta.emoji) {
        updates.push({
          id: existing.id,
          name: meta.name,
          emoji: { id: null, name: meta.emoji },
          moderated: existing.moderated
        })
      }
    }
    if (!updates.length && !missing.length) {
      return current
    }
    if (!forum.guild.members.me?.permissionsIn(forum).has(Perm.ManageChannels)) {
      if (!missing.length) {
        return current
      }
      throw new Problem(
        'Create the six forum tags or allow ManageChannels and leave room for them.'
      )
    }
    if (current.length + missing.length > 20) {
      throw new Problem(
        'Create the six forum tags or allow ManageChannels and leave room for them.'
      )
    }
    const migrated = current.map((tag) => updates.find((u) => u.id === tag.id) ?? tag)
    return (await forum.setAvailableTags([...migrated, ...missing])).availableTags
  }
  async channel(id: string) {
    const c = await this.client.channels.fetch(id)
    if (
      c?.type === ChannelType.DM &&
      c.recipientId &&
      this.config.ownerIds.includes(c.recipientId)
    ) {
      return c
    }
    if (
      !c ||
      c.isDMBased() ||
      c.guildId !== this.config.guildId ||
      !c.isSendable() ||
      c.isVoiceBased()
    ) {
      throw new Problem('Channel outside the configured guild.')
    }
    canView(c.viewable)
    return c
  }
  async thread(id: string) {
    const c = await this.channel(id)
    if (!c.isThread() || c.parentId !== this.config.forumId) {
      throw new Problem('Not a managed forum thread.')
    }
    return c
  }
  async deleteTopic(id: string) {
    try {
      const thread = await this.thread(id)
      await thread.delete('Item external sync turned off in Orca')
    } catch (e) {
      const { status, code } = record(e)
      if (status !== 404 && code !== 10003) {
        throw e
      }
    }
  }
  async create(root: Root, status: string) {
    const forum = await this.forum()
    const tags = await this.tags(forum)
    const thread = await forum.threads.create({
      name: root.name.slice(0, 100),
      appliedTags: [tagFor(tags, status)!.id],
      message: { ...rootBody(root, this.channelsFor(forum.id)), allowedMentions: quiet }
    })
    return thread.id
  }
  async update(thread: string, message: string, root: Root, status: string) {
    const c = await this.thread(thread)
    const tags = await this.tags(await this.forum())
    const extra = c.appliedTags.filter(
      (id) => !tags.some((t) => t.id === id && statusTagNamesAll.has(t.name))
    )
    if (c.archived) {
      await c.setArchived(false)
    }
    await c.edit({
      name: root.name.slice(0, 100),
      appliedTags: [tagFor(tags, status)!.id, ...extra.slice(0, 4)]
    })
    if (!message) {
      return this.send(thread, `overview:${thread}`, rootBody(root, this.channelsFor(thread)))
    }
    await this.edit(thread, message, rootBody(root, this.channelsFor(thread)))
    return message
  }
  async archive(thread: string) {
    const c = await this.thread(thread)
    if (!c.archived) {
      await c.setArchived(true)
    }
  }
  async edit(channel: string, id: string, body: MessageEditOptions) {
    await this.editCard(channel, id, () => body)
  }
  // Builds the edit from the stored message flags so V2 cards are never edited as classic.
  async editCard(channel: string, id: string, build: (v2: boolean) => MessageEditOptions) {
    const c = await this.channel(channel)
    const m = await c.messages.fetch(id)
    if (m.author.id !== this.client.user?.id) {
      throw new Problem('Message is not owned by this bot.')
    }
    await m.edit({ allowedMentions: quiet, ...build(isV2(m.flags)) })
  }
  async delete(channel: string, id: string) {
    const c = await this.channel(channel)
    const m = await c.messages.fetch(id).catch((e: unknown) => {
      if (gone(e)) {
        return null
      }
      throw e
    })
    if (!m) {
      return
    }
    if (m.author.id !== this.client.user?.id) {
      throw new Problem('Message is not owned by this bot.')
    }
    await m.delete().catch((e: unknown) => {
      if (!gone(e)) {
        throw e
      }
    })
  }
  async send(channel: string, id: string, body: MessageCreateOptions) {
    const saved = this.state.sent(id)
    if (saved) {
      return saved
    }
    const c = await this.channel(channel)
    const message = await c.send({
      allowedMentions: quiet,
      ...body,
      nonce: hash(JSON.stringify([channel, id])).slice(0, 24),
      enforceNonce: true
    })
    this.state.remember(id, message.id, channel)
    return message.id
  }
  async react(channel: string, id: string, emoji: string, remove = false) {
    const c = await this.channel(channel)
    if (remove) {
      const part = parseEmoji(emoji)
      if (!part?.name) {
        throw new Problem('Invalid emoji.')
      }
      const key = part.id ? `${part.name}:${part.id}` : encodeURIComponent(part.name)
      await this.client.rest.delete(Routes.channelMessageOwnReaction(c.id, id, key))
      return
    }
    await c.messages.react(id, emoji)
  }
}
