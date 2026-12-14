import { join } from 'node:path'
import { Events, MessageFlags, type ButtonInteraction } from 'discord.js'
import { ask, confirmedEdit, decide, groupFor, optionsOf, orcaConfirmedEdit } from './buttons.ts'
import { Discord } from './discord.ts'
import { diagnostic, source, Serial, Problem, type Config, type Host, type Item } from './config.ts'
import { Downloads, hash } from './media.ts'
import { record, text } from './messages.ts'
import { quiet, safeText } from './markdown.ts'
import { Inbox } from './inbox.ts'
import { Progress } from './progress.ts'
import { syncTopic } from './topics.ts'
import { State } from './state.ts'
import { externalOf, type Params } from './actions.ts'

export class Account {
  api: Discord
  inbox: Inbox
  key: string
  revision: string
  host: Host
  serial = new Serial()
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
    apiMinor = 0
  ) {
    const key = hash(JSON.stringify([bot, config.guildId, config.forumId]))
    const dir = join(base, key)
    this.key = `${source}:${key}`
    this.host = host
    this.revision = revision
    this.notify = notify
    this.log = log
    this.api = new Discord(config, new State(dir))
    this.api.progress = new Progress(this.api, this.serial)
    this.inbox = new Inbox(
      this.api,
      host,
      bot,
      this.key,
      new Downloads(join(dir, 'media')),
      (op, e) => this.warn(op, e),
      apiMinor
    )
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
  run(name: string, fn: () => Promise<unknown>) {
    if (this.stopped) {
      return
    }
    void this.serial
      .run(async () => {
        if (!this.stopped) {
          await fn()
        }
      })
      .catch((e) => this.warn(name, e))
  }
  login(token: string) {
    const { client } = this.api
    client.on(Events.Error, (e) => this.warn('gateway', e))
    client.on(Events.ShardError, (e) => this.warn('gateway', e))
    client.on(Events.ShardDisconnect, () => this.notify())
    client.on(Events.ShardResume, () => this.run('resume', () => this.catchUp()))
    client.on(Events.ClientReady, () => {
      this.notify()
      this.run('startup', async () => {
        await this.catchUp(true)
      })
      if (!this.interval) {
        this.interval = setInterval(
          () =>
            this.run('reconcile', async () => {
              await this.inbox.clear(undefined, Date.now() - 600000)
              await this.sync()
            }),
          300000
        )
      }
    })
    client.on(Events.MessageCreate, (m) => this.run('receive', () => this.inbox.receive(m)))
    client.on(Events.InteractionCreate, (i) => {
      if (i.isButton() && i.customId.startsWith('orca:')) {
        void this.click(i).catch((e) => this.warn('decision', e))
      }
    })
    void client
      .login(token)
      .catch(() => this.warn('login', new Problem('Check Bot Token and Message Content Intent.')))
  }
  async click(i: ButtonInteraction) {
    const { state, config } = this.api
    const choice = state.choice(i.customId)
    if (
      !choice ||
      !config.ownerIds.includes(i.user.id) ||
      i.channelId !== choice.channel ||
      choice.message !== i.message.id ||
      i.message.author.id !== this.api.client.user?.id
    ) {
      await i.reply({ content: 'This decision is not available.', flags: MessageFlags.Ephemeral })
      return
    }
    await i.deferUpdate()
    try {
      if (await this.inbox.muted(choice.external)) {
        throw new Problem('Thread muted.')
      }
      const accepted = await decide(
        state,
        this.host,
        this.inbox.botId,
        i.customId,
        choice,
        i.message.id
      )
      if (!accepted) {
        await i.followUp({ content: 'Already handled.', flags: MessageFlags.Ephemeral })
        return
      }
      await i.editReply({
        ...confirmedEdit(
          `✅ 已确认 · ${choice.prompt || choice.label}`,
          `**你的选择**：${safeText(choice.label)}`,
          '已同步回 Orca · 来自 Discord'
        ),
        allowedMentions: quiet
      })
    } catch (e) {
      this.warn('decision', e)
      await i.followUp({ content: 'Check this decision in Orca.', flags: MessageFlags.Ephemeral })
    }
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
  async sync(uids?: string[]) {
    if (!this.api.client.isReady()) {
      return
    }
    const botId = this.inbox.botId
    const apply = async (item: Item) => {
      if (item.ownerBotId !== botId || this.stopped) {
        return
      }
      await syncTopic(this.api.state, this.api, this.host, this.key, this.api.config.ownerIds, item)
      const topic = this.api.state.topic(item.uid)
      if (topic && item.status !== 'working') {
        await this.inbox.clear(`${this.key}:${topic.thread}`)
      }
    }
    const pending = new Set(
      uids ??
        this.api.state
          .topics()
          .filter((t) => !t.closed)
          .map((t) => t.uid)
    )
    if (!uids) {
      await this.api.forum()
      let cursor: { at: number; number: number } | undefined
      while (!this.stopped) {
        const result = await this.host.call('channel.botItems.list', {
          botId,
          openOnly: true,
          limit: 50,
          cursor
        })
        for (const item of result.items) {
          pending.delete(item.uid)
          try {
            await apply(item)
          } catch (e) {
            this.warn('forum sync', e)
          }
        }
        const last = result.items.at(-1)
        if (!last || result.items.length < 50) {
          break
        }
        if (last.number === cursor?.number && last.lastActivityAt === cursor.at) {
          throw new Problem('Item cursor did not advance.')
        }
        cursor = { at: last.lastActivityAt, number: last.number }
      }
    }
    for (const itemUid of pending) {
      if (this.stopped) {
        break
      }
      try {
        const { item } = await this.host.call('channel.botItems.get', { itemUid })
        if (item) {
          await apply(item)
        }
      } catch (e) {
        this.warn('item sync', e)
      }
    }
  }
  async event(p: Params) {
    const external = externalOf(p)
    const { state } = this.api
    await (p.kind === 'turn-progress'
      ? this.api.progress?.onProgress(p)
      : this.api.progress?.event(p))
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
        await this.api.edit(route.channel, message, orcaConfirmedEdit(title))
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
    await this.api.client.destroy()
    await this.serial.tail
    this.api.state.close()
  }
}
export { reconnectNeeded } from './config.ts'
