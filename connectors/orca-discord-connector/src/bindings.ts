import { record, text } from './messages.ts'
import type { HostResult } from 'orca/host'
import { configOf, Problem, source, type Config, type Host } from './config.ts'

export type Bot = HostResult<'channel.bots.list'>['bots'][number]
export function ownsConnection(bot: Bot) {
  return bot.config?.enabled === true && !bot.config.forumOnly
}

export function primaryConfig(bot: Bot) {
  return bot.config && !bot.config.forumOnly
    ? configOf({ ...bot.config, enabled: ownsConnection(bot) }, bot.id)
    : null
}

export function initialPrimary(bots: Bot[], requestedId: string) {
  const requested = bots.find((bot) => bot.id === requestedId)
  const owners = bots.filter(ownsConnection)
  const linked = owners.find((bot) => {
    const rows = bot.config?.forumBindings
    return Array.isArray(rows) && rows.some((row) => record(row).botId === requestedId)
  })
  if (linked) {
    return linked.id
  }
  if (owners.length === 1 && (!requested || (requested.config && !ownsConnection(requested)))) {
    return owners[0].id
  }
  return requested?.id ?? owners[0]?.id ?? bots[0]?.id
}

export function validateBindings(bots: Bot[], primary: string, config: Config) {
  if (!bots.some((b) => b.id === primary)) {
    throw new Problem('Select an existing Bot.')
  }
  if (!config.enabled) {
    return []
  }
  const ids = new Set([primary, ...(config.forumBindings ?? []).map((b) => b.botId)])
  const forums = new Set([
    config.forumId,
    ...(config.forumBindings ?? []).map((b) => b.forumChannelId)
  ])
  const targets = []
  for (const bot of bots) {
    if (bot.id === primary) {
      continue
    }
    if (ids.has(bot.id)) {
      targets.push(bot)
    }
    const other = bot.config
    // A disabled connection keeps its settings but releases its forum for reuse.
    if (!other || !ownsConnection(bot)) {
      continue
    }
    if (
      ids.has(bot.id) ||
      forums.has(String(other.forumId)) ||
      (Array.isArray(other.forumBindings) &&
        other.forumBindings
          .map(record)
          .some((row) => ids.has(text(row.botId)) || forums.has(text(row.forumChannelId))))
    ) {
      throw new Problem('Each Bot and forum can only be linked once.')
    }
  }
  if (targets.length !== ids.size - 1) {
    throw new Problem('Select an existing Bot.')
  }
  return targets
}

export async function saveBindings(host: Host, id: string, config: Config) {
  const { bots } = await host.call('channel.bots.list', { source })
  const targets = validateBindings(bots, id, config)
  // Host authorizes Item access by presence of this source. Only the primary owns the mapping.
  for (const bot of targets) {
    if (!bot.config) {
      await host.call('channel.bots.updateConfig', {
        source,
        botId: bot.id,
        config: { forumOnly: true, enabled: false }
      })
    }
  }
  await host.call('channel.bots.updateConfig', { source, botId: id, config })
}
