import type { Account } from './account.ts'
import { Problem, source, type Host, type Item } from './config.ts'
import type { Discord } from './discord.ts'
import { record } from './messages.ts'
import type { State, Topic } from './state.ts'

export type Forum = Pick<
  Discord,
  'create' | 'update' | 'archive' | 'send' | 'edit' | 'editCard' | 'react'
> &
  Partial<Pick<Discord, 'config' | 'onWarn' | 'onInfo' | 'channelsFor' | 'channel'>>

export function missingTopic(error: unknown) {
  const { status, code } = record(error)
  return status === 404 && (code === 10003 || code === 10008)
}

async function sameForum(state: State, api: Forum, topic: Topic) {
  if (!api.config) {
    return true
  }
  // Resolve pre-0.8.3 mappings before even a comment-only sync can write to the old forum.
  if (!topic.forumId && api.channel) {
    const channel = await api.channel(topic.thread)
    if (!channel.isThread() || !channel.parentId) {
      throw new Problem('Not a managed forum thread.')
    }
    topic.forumId = channel.parentId
    state.save(topic)
  }
  return topic.forumId === api.config.forumId
}

const deletionAction = (item: Item) => `delete topic for Item #${item.number} (will retry)`

export function clearDeletionWarning(account: Account, item: Item) {
  if (account.lastError?.startsWith(deletionAction(item))) {
    account.lastError = undefined
    account.notify()
  }
}

export async function deleteItemTopic(account: Account, item: Item, topic: Topic) {
  const { api } = account
  api.progress?.cancel(`${account.key}:${topic.thread}`)
  api.state.set(`deleting:${topic.thread}`, '1')
  try {
    await api.deleteTopic(topic.thread)
    api.state.deleteTopic(topic)
  } catch (e) {
    return account.warn(deletionAction(item), e)
  }
  clearDeletionWarning(account, item)
}

export async function syncBinding(
  state: State,
  api: Forum,
  host: Host,
  account: string,
  item: Item,
  sync: () => Promise<void>
) {
  if (state.botId && state.botId !== item.ownerBotId) {
    throw new Problem('Item belongs to another Bot.')
  }
  const prior = state.topic(item.uid)
  if (prior) {
    const externalId = `${account}:${prior.thread}`
    if (
      state.get(`mute:${prior.thread}`) === '1' ||
      (await host.call('channel.seam.readMute', { source, externalId })).muted
    ) {
      return
    }
    let reason = 'forum changed'
    try {
      if (await sameForum(state, api, prior)) {
        await sync()
        return
      }
    } catch (e) {
      const { url } = record(e)
      const channel = typeof url === 'string' ? /\/channels\/([^/?]+)/.exec(url)?.[1] : undefined
      if (!missingTopic(e) || (channel && channel !== prior.thread)) {
        throw e
      }
      reason = 'thread or message missing'
    }
    if (!state.deleteTopic(prior)) {
      return
    }
    api.onInfo?.(`Item #${item.number}: removed stale topic (${reason}).`)
  }
  // A failure in the configured destination must surface, never trigger another recreation.
  await sync()
}
