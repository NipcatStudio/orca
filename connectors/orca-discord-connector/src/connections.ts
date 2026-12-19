import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Account, reconnectNeeded } from './account.ts'
import { ownsConnection, primaryConfig, validateBindings } from './bindings.ts'
import { diagnostic, keyFor, Problem, seamWatch, source, type Config } from './config.ts'
import { hash } from './media.ts'
import type { Runtime } from './main.ts'
import { partitionKey } from './state.ts'

const profileDir = (partition: string) => join(homedir(), '.orca', 'discord-bot', partition)
const isProfile = (id: unknown): id is string =>
  typeof id === 'string' && /^[-a-f0-9]{36}$/.test(id)

export async function topicIds(runtime: Runtime, botId: string, guildId: string, forumId: string) {
  const account = runtime.accounts.get(botId)
  if (account) {
    return new Set(account.api.state.topics().map((t) => t.uid))
  }
  const profile = await runtime.orca.storage.get('profile')
  if (!isProfile(profile)) {
    return new Set<string>()
  }
  const path = join(profileDir(profile), partitionKey(botId, guildId, forumId), 'state.db')
  if (!existsSync(path)) {
    return new Set<string>()
  }
  // Paused Bots keep their local history without opening a writable Account.
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return new Set(
      db
        .prepare('SELECT uid FROM item_topics')
        .all()
        .map((row) => String(row.uid))
    )
  } finally {
    db.close()
  }
}

async function baseDir(runtime: Runtime) {
  const { storage } = runtime.orca
  let partition = await storage.get('profile')
  if (!isProfile(partition)) {
    partition = randomUUID()
    await storage.set('profile', partition)
  }
  return profileDir(partition)
}

type Connection = { config: Config; token: string; revision: string; active: Set<string> }

async function connections(runtime: Runtime) {
  const { secrets } = runtime.orca
  const wanted = new Map<string, Connection>()
  const tokens = new Set<string>()
  runtime.issues.clear()
  for (const bot of runtime.bots) {
    if (bot.paused || !ownsConnection(bot)) {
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
        if (!target.config) {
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
          runtime.overrides,
          runtime.coreSync,
          owner
        )
      primary = create(id, config)
      const { watchedChannelLanes: _watchedChannelLanes, ...secondaryBase } = config
      for (const { botId, forumChannelId, defaultInboundLaneId = '' } of config.forumBindings ??
        []) {
        if (active.has(botId)) {
          create(
            botId,
            {
              ...secondaryBase,
              forumId: forumChannelId,
              defaultInboundLaneId,
              watchedChannelIds: []
            },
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
