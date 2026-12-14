import type { ChannelType } from 'discord.js'
import type { Entry } from './messages.ts'
export type Incoming = Entry & {
  id: string
  content: string
  author: { id: string; bot: boolean; displayName?: string; username?: string }
  channelId: string
  guildId?: string | null
  webhookId?: string | null
  system?: boolean
  url?: string
  mentions: {
    roles?: {
      values(): Iterable<{ id: string; managed: boolean; tags?: { botId?: string | null } | null }>
    }
    users: { has(id: string): boolean }
  }
  channel: {
    type: ChannelType
    isThread(): boolean
    parentId?: string | null
    name?: string | null
    messages: { fetch(id: string): Promise<Entry> }
  }
}

export function mentionOf(m: Incoming, self: string) {
  const role = [...(m.mentions.roles?.values() ?? [])].find(
    (r) => r.managed && r.tags?.botId === self
  )
  const mentionedSelf = m.mentions.users.has(self) || !!role
  const body = m.content.replace(
    /^\s*<@([!&]?)(\d+)>\s*/,
    (prefix: string, kind: string, id: string) =>
      (kind === '&' ? role?.id === id : id === self) ? '' : prefix
  )
  const mentionsOtherOnly = !mentionedSelf && /<@[!&]?\d+>/.test(m.content)
  return { body, mentionedSelf, mentionsOtherOnly }
}
