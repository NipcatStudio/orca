import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ChannelWorkerMethod, OrcaWorkerApi } from 'orca/worker'
import type { Disposable, HostResult } from 'orca/host'
import { Account } from './account.ts'
import type { Params } from './actions.ts'
import { configOf, diagnostic, keyFor, Problem, Serial, source } from './config.ts'
import { hash } from './media.ts'
import { record, text } from './messages.ts'

import { handlers as buildHandlers, type Handler } from './handlers.ts'

type Bot = HostResult<'channel.bots.list'>['bots'][number]
export class Runtime {
  orca: OrcaWorkerApi
  accounts = new Map<string, Account>()
  bots: Bot[] = []
  issues = new Map<string, string>()
  serial = new Serial()
  subscriptions: Disposable[] = []
  timer?: NodeJS.Timeout
  stopped = false
  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
  }
  status(bot: string) {
    const account = bot ? this.accounts.get(bot) : this.accounts.values().next().value
    const summary = account?.summary()
    const error = this.issues.get(bot)
    const configured = this.bots.find((b) => b.id === bot)
    return (
      summary ?? {
        configured: !!configured?.config,
        enabled: !!configured && !configured.paused && configured.config?.enabled !== false,
        connected: false,
        state: error ? 'degraded' : 'disconnected',
        ...(error ? { lastError: error } : {})
      }
    )
  }
  notify() {
    if (!this.stopped) {
      void this.orca.host
        .call('channel.statusChanged', { source, status: this.status('') })
        .catch(() => this.orca.log('Channel status unavailable.'))
    }
  }
  async refresh() {
    if (this.stopped) {
      return
    }
    const { host, storage, secrets } = this.orca
    this.bots = (await host.call('channel.bots.list', { source })).bots
    const wanted = new Set<string>()
    const tokens = new Set<string>()
    this.issues.clear()
    const start: (() => void)[] = []
    for (const bot of this.bots) {
      if (bot.paused || !bot.config || bot.config.enabled === false) {
        continue
      }
      try {
        const config = configOf(bot.config)
        const token = await secrets.get(keyFor(bot.id))
        if (!token) {
          throw new Problem('Save a Bot Token in Discord settings.')
        }
        if (tokens.has(token) || tokens.size >= 16) {
          throw new Problem('Use a unique Discord bot for each connection (maximum 16).')
        }
        tokens.add(token)
        const revision = hash(JSON.stringify([config, token]))
        const previous = this.accounts.get(bot.id)
        if (previous?.revision !== revision) {
          let partition = await storage.get('profile')
          if (typeof partition !== 'string' || !/^[-a-f0-9]{36}$/.test(partition)) {
            partition = randomUUID()
            await storage.set('profile', partition)
          }
          if (previous) {
            this.accounts.delete(bot.id)
            await previous.close()
          }
          const account = new Account(
            host,
            bot.id,
            config,
            join(homedir(), '.orca', 'discord-bot', partition),
            revision,
            () => this.notify()
          )
          this.accounts.set(bot.id, account)
          start.push(() => account.login(token))
        }
        wanted.add(bot.id)
      } catch (e) {
        this.issues.set(bot.id, diagnostic('configuration', e).error)
      }
    }
    for (const [id, account] of this.accounts) {
      if (!wanted.has(id)) {
        this.accounts.delete(id)
        await account.close()
      }
    }
    const accounts = [...this.accounts.values()].map((a) => a.key)
    try {
      await host.call('channel.register', { source, accounts, status: this.status('') })
      await host.call('channel.seam.watch', { source })
    } finally {
      if (!this.stopped) {
        for (const launch of start) {
          launch()
        }
      }
    }
  }
  schedule(delay = 500) {
    if (this.stopped) {
      return
    }
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      void this.serial
        .run(() => this.refresh())
        .catch(() => {
          this.orca.log('Channel registration unavailable; retrying.')
          this.schedule(15000)
        })
    }, delay)
  }
  async settings(action: string, p: Params) {
    const id = text(p.botId)
    if (action === 'list') {
      const { bots } = await this.orca.host.call('channel.bots.list', { source })
      return bots.map((b) => ({
        id: b.id,
        name: b.name,
        key: keyFor(b.id),
        config: b.config ? configOf(b.config) : null,
        status: this.status(b.id)
      }))
    }
    if (!this.bots.some((b) => b.id === id)) {
      throw new Problem('Select an existing Bot.')
    }
    if (action === 'sync') {
      const account = this.accounts.get(id)
      if (!account) {
        throw new Problem('Connect this Bot first.')
      }
      account.run('sync', () => account.catchUp())
      return { ok: true }
    }
    if (action !== 'save') {
      throw new Problem('Unknown settings action.')
    }
    const config = configOf(p.config)
    if (config.enabled && !(await this.orca.secrets.get(keyFor(id)))) {
      throw new Problem('A Bot Token is required.')
    }
    await this.orca.host.call('channel.bots.updateConfig', { source, botId: id, config })
    await this.serial.run(() => this.refresh())
    return { ok: true }
  }
  async start() {
    const handlers: Record<ChannelWorkerMethod, Handler> = buildHandlers(this)
    const registered = (name: string): name is ChannelWorkerMethod => Object.hasOwn(handlers, name)
    for (const method of Object.keys(handlers).filter(registered)) {
      this.subscriptions.push(
        this.orca.channels.handle(method, async (raw, ctx) => {
          if (ctx.source !== source || ctx.signal.aborted) {
            throw new Problem('Unavailable channel.')
          }
          try {
            return (await handlers[method](record(raw), raw)) ?? null
          } catch (e) {
            throw new Error(diagnostic(method, e).error)
          }
        })
      )
    }
    for (const name of ['list', 'save', 'sync']) {
      this.subscriptions.push(
        this.orca.panels.handle(`discord.${name}`, async (raw) => {
          try {
            return await this.settings(name, record(raw))
          } catch (e) {
            throw new Error(diagnostic('settings', e).error)
          }
        })
      )
    }
    try {
      await this.serial.run(() => this.refresh())
    } catch {
      this.orca.log('Channel registration pending.')
      this.schedule(15000)
    }
  }
  async close() {
    if (this.stopped) {
      return
    }
    this.stopped = true
    clearTimeout(this.timer)
    for (const s of this.subscriptions) {
      s.dispose()
    }
    await this.serial.tail
    await Promise.all([...this.accounts.values()].map((a) => a.close()))
    this.accounts.clear()
    await this.orca.host
      .call('channel.seam.unwatch', { source })
      .catch(() => this.orca.log('Channel already detached.'))
  }
}
let current: Runtime | undefined
export default async function activate(orca: OrcaWorkerApi) {
  await deactivate()
  current = new Runtime(orca)
  await current.start()
}
export async function deactivate() {
  await current?.close()
  current = undefined
}
