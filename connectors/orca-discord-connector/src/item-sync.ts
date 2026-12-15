import type { Params } from './actions.ts'
import { initialPrimary, primaryConfig, type Bot } from './bindings.ts'
import { diagnostic, laneNameOf, Problem, type Config, type Item } from './config.ts'
import { topicIds } from './connections.ts'
import { activeLanes } from './draft.ts'
import type { Runtime } from './main.ts'
import { text } from './messages.ts'
import { openItems } from './open-items.ts'
import { resolveItemSyncPolicy, type SyncOverride } from './sync-policy.ts'

function targets(runtime: Runtime, primaryId: string) {
  const primary = runtime.bots.find((bot) => bot.id === primaryId)
  const config = primary && primaryConfig(primary)
  if (!config?.enabled) {
    throw new Problem('Connect this Bot first.')
  }
  const forums = new Map([[primaryId, config.forumId]])
  for (const binding of config.forumBindings ?? []) {
    forums.set(binding.botId, binding.forumChannelId)
  }
  return { config, forums }
}

function itemState(item: Item, config: Config, hasExistingTopic: boolean, mode?: SyncOverride) {
  return {
    hasExistingTopic,
    ...resolveItemSyncPolicy(item, config.outboundSync, hasExistingTopic, mode)
  }
}

async function itemsFor(runtime: Runtime, bot: Bot, config: Config, forumId: string) {
  const [lanes, overrides, topics] = await Promise.all([
    activeLanes(runtime.orca, bot.id),
    runtime.overrides.read(bot.id),
    topicIds(runtime, bot.id, config.guildId, forumId)
  ])
  const result = []
  for await (const item of openItems(runtime.orca.host, bot.id)) {
    if (item.ownerBotId !== bot.id) {
      continue
    }
    result.push({
      botId: bot.id,
      botName: bot.name,
      itemUid: item.uid,
      title: item.title,
      number: item.number,
      laneName: item.laneId ? laneNameOf(item, lanes) || item.laneId : 'Home',
      ...itemState(item, config, topics.has(item.uid), overrides.get(item.uid))
    })
  }
  return result
}

export async function listItems(runtime: Runtime, primaryId: string) {
  const { config, forums } = targets(runtime, primaryId)
  const groups = await Promise.all(
    [...forums].map(async ([botId, forumId]) => {
      const bot = runtime.bots.find((b) => b.id === botId)
      try {
        if (!bot) {
          throw new Problem('Bot unavailable.')
        }
        return { items: await itemsFor(runtime, bot, config, forumId) }
      } catch (e) {
        return { items: [], error: diagnostic(bot?.name || 'Bot', e).error }
      }
    })
  )
  return {
    items: groups.flatMap((g) => g.items),
    errors: groups.flatMap((g) => (g.error ? [g.error] : []))
  }
}

export async function setItemSync(runtime: Runtime, botId: string, p: Params) {
  const itemUid = text(p.itemUid).trim()
  const mode = p.mode
  if (!itemUid || (mode !== 'on' && mode !== 'off' && mode !== 'inherit')) {
    throw new Problem('Invalid Item or sync mode.')
  }
  const account = runtime.accounts.get(botId)
  const primaryId = account?.primary.inbox.botId ?? initialPrimary(runtime.bots, botId)
  if (!primaryId || (p.primaryId && primaryId !== p.primaryId)) {
    throw new Problem('Connect this Bot first.')
  }
  const { config, forums } = targets(runtime, primaryId)
  const forumId = forums.get(botId)
  if (!forumId) {
    throw new Problem('Connect this Bot first.')
  }
  const { item } = await runtime.orca.host.call('channel.botItems.get', { itemUid })
  if (!item || item.uid !== itemUid || item.ownerBotId !== botId || item.closedAt !== null) {
    throw new Problem('Item unavailable.')
  }
  const apply = async () => {
    const existing = account
      ? !!account.api.state.topic(itemUid)
      : (await topicIds(runtime, botId, config.guildId, forumId)).has(itemUid)
    await runtime.overrides.set(botId, itemUid, mode)
    const state = itemState(item, config, existing, mode)
    if (!state.enabled) {
      return state
    }
    if (!account?.api.client.isReady()) {
      return { ...state, error: 'Saved. Discord is disconnected.' }
    }
    const failure = await account.sync([itemUid]).catch((e) => account.warn('manual item sync', e))
    const current = itemState(item, config, !!account.api.state.topic(itemUid), mode)
    return failure ? { ...current, error: failure.error } : current
  }
  if (!account) {
    return apply()
  }
  const result = await account.run('manual item sync', apply)
  if (!result) {
    throw new Problem('Connect this Bot first.')
  }
  return result
}
