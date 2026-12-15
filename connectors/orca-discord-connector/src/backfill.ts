import { ChannelType } from 'discord.js'
import type { Inbox } from './inbox.ts'
import { record } from './messages.ts'

export function notificationChannel(type: ChannelType) {
  return type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement
}

export async function backfill(inbox: Inbox) {
  const { state, config } = inbox.api
  const cursors = new Map(state.cursors().map(({ channel, message }) => [channel, message]))
  const watched = new Set(config.watchedChannelIds)
  for (const channel of new Set([...watched, ...cursors.keys()])) {
    const message = cursors.get(channel)
    const key = `watchScope:${channel}`
    const scope = watched.has(channel) ? (config.watchedIncludeBots ? 'all' : 'owners') : 'off'
    const previous = state.get(key)
    if (scope === 'off' && previous && previous !== scope) {
      state.set(key, scope)
    }
    const onMissing = (error: unknown) => {
      const { status, code } = record(error)
      if (status !== 404 || code !== 10003) {
        throw error
      }
      if (message) {
        state.dropCursor(channel, message)
      }
      return null
    }
    try {
      const c = await inbox.api.channel(channel).catch(onMissing)
      if (!c) {
        continue
      }
      const direct = scope !== 'off' && notificationChannel(c.type)
      if (direct) {
        // Preserve existing cursors on upgrade, but never replay a newly enabled feed.
        if (!message || previous === 'off' || (previous === 'owners' && scope === 'all')) {
          const latest = await c.messages.fetch({ limit: 1 }).catch(onMissing)
          if (latest) {
            // An empty channel's creation snowflake precedes its first post.
            state.advance(channel, latest.values().next().value?.id ?? channel)
            state.set(key, scope)
          }
          continue
        }
        if (previous !== scope) {
          state.set(key, scope)
        }
      }
      if (!message) {
        continue
      }
      let after = message
      for (let page = 0; page < 4; page++) {
        const list = await c.messages.fetch({ after, limit: 100 }).catch(onMissing)
        if (!list) {
          break
        }
        for (const m of [...list.values()].sort(
          (a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id)
        )) {
          await inbox.receive(m)
          after = m.id
        }
        if (list.size && direct) {
          state.advance(channel, after)
        }
        if (list.size < 100) {
          break
        }
      }
    } catch (e) {
      inbox.warn('backfill', e)
    }
  }
}
