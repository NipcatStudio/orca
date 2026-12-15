import { join } from 'node:path'
import type { ButtonInteraction, StringSelectMenuInteraction } from 'discord.js'
import { ask, groupFor, optionsOf, orcaArchiveEdit } from './buttons.ts'
import { handleClick } from './card-actions.ts'
import { Discord } from './discord.ts'
import { diagnostic, source, Serial, Problem, type Config, type Host, type Item } from './config.ts'
import { Downloads } from './media.ts'
import { record, text } from './messages.ts'
import { Inbox } from './inbox.ts'
import { Progress } from './progress.ts'
import type { ItemOverrides } from './item-overrides.ts'
import { openItems } from './open-items.ts'
import { resolveItemSyncPolicy, syncLanes } from './sync-policy.ts'
import { syncTopic } from './topics.ts'
import { deleteItemTopic, clearDeletionWarning } from './topic-binding.ts'
import { externalOf, type Params } from './actions.ts'
import { connect } from './gateway.ts'
import { State, partitionKey } from './state.ts'

export class Account {
  primary: Account
  forums = new Map<string, Account>()
  api: Discord
  inbox: Inbox
  key: string
  revision: string
  host: Host
  serial = new Serial()
  private enabledLanes = new Set<string>()
  lastError: string | undefined
  stopped = false
  interval?: NodeJS.Timeout
  notify: () => void
  log: (line: string) => void
  constructor(
    host: Host,
    bot: string,
    config: Config,
    base: string,
    revision: string,
    notify: () => void,
    log: (line: string) => void,
    overrides: ItemOverrides,
    coreSync = false,
    primary?: Account
  ) {
    this.primary = primary ?? this
    const key = partitionKey(bot, config.guildId, config.forumId)
    const dir = join(base, key)
    this.key = `${source}:${key}`
    this.host = host
    this.revision = revision
    this.notify = notify
    this.log = log
    this.api = new Discord(config, new State(dir, bot), primary?.api.client)
    this.api.progress = new Progress(this.api, this.serial)
    this.api.onWarn = (op, e) => this.log(`[discord-bot] ${diagnostic(op, e).error}`)
    this.api.onInfo = (message) => this.log(`[discord-bot] ${message}`)
    this.inbox = new Inbox(
      this.api,
      host,
      bot,
      this.key,
      new Downloads(join(dir, 'media')),
      overrides,
      coreSync,
      (op, e) => this.warn(op, e)
    )
    this.primary.forums.set(config.forumId, this)
    this.inbox.forumOnly = !!primary
    this.inbox.accepts = (m) => {
      const parent = m.channel.isThread() ? m.channel.parentId : null
      if (parent && this.primary.forums.has(parent)) {
        return this.primary.forums.get(parent) === this
      }
      return (
        this === this.primary && !config.forumBindings?.some((b) => b.forumChannelId === parent)
      )
    }
  }
  summary() {
    const connected = this.api.client.isReady()
    return {
      configured: true,
      enabled: true,
      connected,
      state: this.lastError ? 'degraded' : connected ? 'connected' : 'connecting',
      ...(this.lastError ? { lastError: this.lastError } : {})
    }
  }
  warn(op: string, e: unknown) {
    const result = diagnostic(op, e)
    if (this.lastError !== result.error) {
      this.lastError = result.error
      this.log(`[discord-bot] ${result.error}`)
      this.notify()
    }
    return result
  }
  run<T>(name: string, fn: () => Promise<T>) {
    const task = this.serial.run(async () => {
      if (!this.stopped) {
        return fn()
      }
    })
    void task.catch((e) => this.warn(name, e))
    return task
  }
  login(token: string) {
    connect(this, token)
  }
  async click(i: ButtonInteraction | StringSelectMenuInteraction) {
    const parent = i.channel?.isThread() ? i.channel.parentId : null
    const forums = this.primary.forums
    const target = parent
      ? forums.get(parent)
      : [...forums.values()].find((a) => a.api.state.bound(i.channelId))
    await handleClick(target ?? this.primary, i)
  }
  async catchUp(startup = false) {
    this.lastError = undefined
    if (startup) {
      await this.inbox.clear()
    }
    await this.api.progress?.sweep()
    this.notify()
    await this.inbox.backfill()
    await this.sync()
  }
  async sync(uids?: string[], lanesChanged = false) {
    if (!this.api.client.isReady()) {
      return
    }
    const botId = this.inbox.botId
    const lanes = this.inbox.coreSync
      ? await syncLanes(this.host, botId)
          .then((result) => result.byId)
          .catch((e) => {
            this.warn('lane sync', e)
            return undefined
          })
      : undefined
    if (lanesChanged && !lanes) {
      return
    }
    if (!uids && lanes) {
      const enabled = new Set(
        [...lanes.values()].filter((l) => l.externalSyncDefault).map((l) => l.id)
      )
      const added = [...enabled].some((id) => !this.enabledLanes.has(id))
      this.enabledLanes = enabled
      if (lanesChanged && !added) {
        return
      }
    }
    const overrides = await this.inbox.overrides.read(botId)
    const { state } = this.api
    const apply = async (item: Item, mappedOnly = false) => {
      if (item.ownerBotId !== botId || this.stopped) {
        return
      }
      const topic = state.topic(item.uid)
      const policy = resolveItemSyncPolicy(
        item,
        this.api.config.outboundSync,
        !!topic,
        overrides.get(item.uid),
        lanes
      )
      if (!policy.enabled) {
        if (policy.reason === 'override_off' && topic) {
          return deleteItemTopic(this, item, topic)
        }
        return
      }
      if (topic && state.deleting(topic.thread)) {
        state.set(`deleting:${topic.thread}`, '0')
        clearDeletionWarning(this, item)
      }
      if (mappedOnly && topic?.closed) {
        return
      }
      const synced = await syncTopic(
        state,
        this.api,
        this.host,
        this.key,
        this.api.config.ownerIds,
        item,
        (external) => this.inbox.clear(external),
        lanes && (lanes.get(item.laneId ?? '')?.name ?? '')
      )
      if (!synced && uids?.length === 1) {
        return diagnostic('item sync', new Problem('This thread is muted or unavailable.'))
      }
    }
    const pending = new Set(uids ?? state.topics().map((t) => t.uid))
    if (!uids) {
      for await (const item of openItems(this.host, botId)) {
        if (this.stopped) {
          return
        }
        pending.delete(item.uid)
        try {
          await apply(item)
        } catch (e) {
          this.warn('forum sync', e)
        }
      }
    }
    for (const itemUid of pending) {
      if (this.stopped) {
        break
      }
      try {
        const { item } = await this.host.call('channel.botItems.get', { itemUid })
        if (item && item.uid === itemUid && item.ownerBotId === botId) {
          const failure = await apply(item, !uids)
          if (uids?.length === 1) {
            return failure
          }
        } else if (uids?.length === 1) {
          return diagnostic('item sync', new Problem('Item unavailable.'))
        }
      } catch (e) {
        const failure = this.warn('item sync', e)
        if (uids?.length === 1) {
          return failure
        }
      }
    }
  }
  async event(p: Params) {
    const external = externalOf(p)
    const { state } = this.api
    await this.api.progress?.event(p)
    const route = state.route(external)
    if (!route) {
      return
    }
    if (p.kind === 'turn-ended' || p.kind === 'unlinked') {
      await this.inbox.clear(external)
      if (p.kind === 'turn-ended') {
        await this.host.call('channel.seam.leaveLines', {
          source,
          externalId: external,
          kind: 'turn-ended',
          turnId: typeof p.turnId === 'number' ? p.turnId : undefined
        })
      }
    }
    if (p.kind !== 'prompt' || (await this.inbox.muted(external))) {
      return
    }
    const prompt = record(p.prompt)
    const promptId = text(prompt.promptId)
    if (!promptId) {
      return
    }
    const group = groupFor(external, { promptId })
    if (p.answered) {
      const message = state.sent(`ask:${group}`)
      if (message && state.claim(group, 'orca')) {
        const title = state.get(`askPrompt:${group}`) || '决策'
        const input = { prompt: title, channel: route.channel, message }
        await this.api.editCard(route.channel, message, (v2) =>
          orcaArchiveEdit(state, group, input, v2)
        )
      }
      return
    }
    const body =
      text(prompt.question) ||
      text(prompt.summary) ||
      text(prompt.tool) ||
      text(prompt.text) ||
      'Open Orca to answer.'
    await ask(
      state,
      this.api,
      this.api.config.ownerIds,
      route,
      { promptId },
      body,
      optionsOf(prompt.options).filter((o) => o.id)
    )
  }
  async close() {
    this.stopped = true
    clearInterval(this.interval)
    this.api.progress?.dispose()
    if (this === this.primary) {
      await Promise.all([...this.forums.values()].filter((a) => a !== this).map((a) => a.close()))
      await this.api.client.destroy()
    }
    await this.serial.tail
    this.api.state.close()
  }
}
export { reconnectNeeded } from './config.ts'
