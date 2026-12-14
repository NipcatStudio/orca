import {
  Client,
  Routes,
  parseEmoji,
  ChannelType,
  GatewayIntentBits as Intents,
  Partials,
  PermissionFlagsBits as Perm,
  type MessageCreateOptions,
  type MessageEditOptions,
  type ForumChannel
} from 'discord.js'
import { Problem, type Config } from './config.ts'
import { quiet } from './markdown.ts'
import { hash } from './media.ts'
import type { State } from './state.ts'
import type { Progress } from './progress.ts'
export const gone = (e: unknown) => {
  const raw = (e ?? {}) as { status?: unknown; code?: unknown }
  return raw.status === 404 || raw.code === 10008
}
export const statuses = ['planned', 'in_progress', 'needs_you', 'waiting', 'done', 'canceled']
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
export type Root = {
  title: string
  description: string
  color?: number
  fields?: { name: string; value: string; inline?: boolean }[]
  footer: { text: string }
  timestamp?: string
  name?: string
}
function embedOf(root: Root) {
  return {
    title: root.title,
    description: root.description,
    ...(root.color !== undefined ? { color: root.color } : {}),
    ...(root.fields ? { fields: root.fields } : {}),
    footer: root.footer,
    ...(root.timestamp ? { timestamp: root.timestamp } : {})
  }
}
export function canView(visible: boolean) {
  if (!visible) {
    throw new Problem('ViewChannel is missing for the configured forum.')
  }
}
export class Discord {
  client = gateway()
  config: Config
  state: State
  progress?: Progress
  constructor(config: Config, state: State) {
    this.config = config
    this.state = state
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
    const missing = statuses.filter((name) => !forum.availableTags.some((tag) => tag.name === name))
    if (!missing.length) {
      return forum.availableTags
    }
    if (
      !forum.guild.members.me?.permissionsIn(forum).has(Perm.ManageChannels) ||
      forum.availableTags.length + missing.length > 20
    ) {
      throw new Problem(
        'Create the six forum tags or allow ManageChannels and leave room for them.'
      )
    }
    return (
      await forum.setAvailableTags([...forum.availableTags, ...missing.map((name) => ({ name }))])
    ).availableTags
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
  async create(root: Root, status: string) {
    const forum = await this.forum()
    const tags = await this.tags(forum)
    const thread = await forum.threads.create({
      name: (root.name || root.title).slice(0, 100),
      appliedTags: [tags.find((t) => t.name === status)!.id],
      message: { embeds: [embedOf(root)], allowedMentions: quiet }
    })
    return thread.id
  }
  async update(thread: string, message: string, root: Root, status: string) {
    const c = await this.thread(thread)
    const tags = await this.tags(await this.forum())
    const extra = c.appliedTags.filter(
      (id) => !tags.some((t) => t.id === id && statuses.includes(t.name))
    )
    if (c.archived) {
      await c.setArchived(false)
    }
    await c.edit({
      name: (root.name || root.title).slice(0, 100),
      appliedTags: [tags.find((t) => t.name === status)!.id, ...extra.slice(0, 4)]
    })
    if (!message) {
      return this.send(thread, `overview:${thread}`, { embeds: [embedOf(root)] })
    }
    await this.edit(thread, message, { embeds: [embedOf(root)] })
    return message
  }
  async archive(thread: string) {
    const c = await this.thread(thread)
    if (!c.archived) {
      await c.setArchived(true)
    }
  }
  async edit(channel: string, id: string, body: MessageEditOptions) {
    const c = await this.channel(channel)
    const m = await c.messages.fetch(id)
    if (m.author.id !== this.client.user?.id) {
      throw new Problem('Message is not owned by this bot.')
    }
    await m.edit({ allowedMentions: quiet, ...body })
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
      nonce: hash(id).slice(0, 24),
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
