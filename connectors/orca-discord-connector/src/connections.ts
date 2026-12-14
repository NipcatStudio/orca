import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Account, reconnectNeeded } from './account.ts'
import { primaryConfig, validateBindings } from './bindings.ts'
import { diagnostic, keyFor, Problem, seamWatch, source, type Config } from './config.ts'
import { hash } from './media.ts'
import type { Runtime } from './main.ts'

async function baseDir(runtime: Runtime) {
  const { storage } = runtime.orca
  let partition = await storage.get('profile')
  if (typeof partition !== 'string' || !/^[-a-f0-9]{36}$/.test(partition)) {
    partition = randomUUID()
    await storage.set('profile', partition)
  }
  return join(homedir(), '.orca', 'discord-bot', partition)
}

type Connection = { config: Config; token: string; revision: string; active: Set<string> }

async function connections(runtime: Runtime) {
  const { secrets } = runtime.orca
  const wanted = new Map<string, Connection>()
  const tokens = new Set<string>()
  runtime.issues.clear()
  for (const bot of runtime.bots) {
    if (bot.paused || !bot.config || bot.config.enabled === false) {
      continue
    }
    try {
      const config = primaryConfig(bot)
      if (!config) {
        continue
      }
      const targets = validateBindings(runtime.bots, bot.id, config)
      const active = new Set<string>()
      for (const target of targets) {
        if (!target.config?.forumOnly) {
          runtime.issues.set(target.id, 'Save the primary Bot settings to authorize this forum.')
        } else if (!target.paused) {
          active.add(target.id)
        }
      }
      const token = await secrets.get(keyFor(bot.id))
      if (!token) {
        throw new Problem('Save a Bot Token in Discord settings.')
      }
      if (tokens.has(token) || tokens.size >= 16) {
        throw new Problem('Use a unique Discord bot for each connection (maximum 16).')
      }
      tokens.add(token)
      const revision = hash(JSON.stringify([config, token, ...[...active].sort()]))
      wanted.set(bot.id, { config, token, revision, active })
    } catch (e) {
      runtime.issues.set(bot.id, diagnostic('configuration', e).error)
    }
  }
  return wanted
}

export async function refreshConnections(runtime: Runtime) {
  if (runtime.stopped) {
    return
  }
  const { host, api } = runtime.orca
  runtime.bots = (await host.call('channel.bots.list', { source })).bots
  const wanted = await connections(runtime)
  for (const [id, a] of runtime.accounts) {
    if (a.primary !== a) {
      continue
    }
    const next = wanted.get(id)
    if (!next || reconnectNeeded(a, next.revision)) {
      for (const member of a.forums.values()) {
        runtime.accounts.delete(member.inbox.botId)
      }
      await a.close()
    }
  }
  const minor = Number(api?.minor ?? 0)
  const start: (() => void)[] = []
  for (const [id, { config, token, revision, active }] of wanted) {
    if (runtime.accounts.has(id)) {
      continue
    }
    let primary: Account | undefined
    try {
      const base = await baseDir(runtime)
      const create = (botId: string, settings: Config, owner?: Account) =>
        new Account(
          host,
          botId,
          settings,
          base,
          revision,
          () => runtime.notify(),
          (line) => runtime.orca.log(line),
          minor,
          owner
        )
      primary = create(id, config)
      for (const { botId, forumChannelId } of config.forumBindings ?? []) {
        if (active.has(botId)) {
          create(
            botId,
            { ...config, forumId: forumChannelId, defaultInboundLaneId: '', watchedChannelIds: [] },
            primary
          )
        }
      }
      for (const member of primary.forums.values()) {
        runtime.accounts.set(member.inbox.botId, member)
      }
      start.push(() => primary?.login(token))
    } catch (e) {
      await primary?.close()
      runtime.issues.set(id, diagnostic('configuration', e).error)
    }
  }
  // Only the primary starts seam conversations and receives outbox deliveries.
  const roots = [...runtime.accounts.values()].filter((a) => a === a.primary)
  try {
    await host.call('channel.register', {
      source,
      accounts: roots.map((a) => a.key),
      status: runtime.status('')
    })
    await host.call(
      'channel.seam.watch',
      seamWatch(
        minor,
        roots.map((a) => a.api.config)
      )
    )
  } finally {
    if (!runtime.stopped) {
      for (const launch of start) {
        launch()
      }
    }
  }
}
