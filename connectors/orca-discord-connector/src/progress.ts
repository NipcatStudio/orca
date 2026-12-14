import { MessageFlags } from 'discord.js'
import { externalOf, type Params } from './actions.ts'
import type { Serial } from './config.ts'
import { gone, type Discord } from './discord.ts'
import { safeText } from './markdown.ts'
import { record, text } from './messages.ts'

export type Step = { title: string; status: 'pending' | 'in_progress' | 'completed' }
const TIMING = { create: 1500, edit: 1500, fallback: 45000 } as const
type Live = { turn: number; startedAt: number; text: string; steps: Step[]; closed: boolean }
const marks: Record<Step['status'], string> = { completed: '✓', in_progress: '▸', pending: '·' }

function stepsOf(value: unknown): Step[] {
  return (Array.isArray(value) ? value.slice(0, 20).map(record) : []).flatMap((s) => {
    const title = text(s.title).replace(/\s+/g, ' ').trim().slice(0, 120)
    const status = s.status === 'completed' || s.status === 'in_progress' ? s.status : 'pending'
    return title ? [{ title, status }] : []
  })
}
export function renderProgress(live: Live, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - live.startedAt) / 1000))
  const summary = text(live.text).replace(/\s+/g, ' ').trim().slice(0, 120)
  const shown = (live.steps ?? []).slice(0, 8).map((s) => `${marks[s.status]} ${s.title}`)
  const folded = live.steps.length > 8 ? [`+${live.steps.length - 8} more`] : []
  const lines = [`⏳ 处理中… · ${seconds}s`, ...(summary ? [summary] : []), ...shown, ...folded]
  return safeText(lines.join('\n')).slice(0, 1900)
}

export class Progress {
  live = new Map<string, Live>()
  timers = new Map<string, NodeJS.Timeout>()
  api: Discord
  serial: Serial
  constructor(api: Discord, serial: Serial) {
    this.api = api
    this.serial = serial
  }
  private stop(key: string) {
    clearTimeout(this.timers.get(key))
    this.timers.delete(key)
  }
  private after(key: string, ms: number, fn: () => Promise<unknown>) {
    this.stop(key)
    const timer = setTimeout(() => {
      this.timers.delete(key)
      void this.serial.run(fn).catch(() => {})
    }, ms)
    this.timers.set(key, timer)
  }
  dispose() {
    this.timers.forEach((timer) => clearTimeout(timer))
    this.timers.clear()
    this.live.clear()
  }
  async event(p: Params) {
    const external = externalOf(p)
    if (!external) {
      return
    }
    if (p.kind === 'turn-started' || p.kind === 'unlinked') {
      return this.clear(external)
    }
    if (p.kind === 'turn-ended') {
      return this.finish(external)
    }
    if (p.kind !== 'activity' && p.kind !== 'turn-progress') {
      return
    }
    const state = this.api.state
    const route = state.route(external)
    const notice = state.get(`extnotice:${external}`) === '1'
    if (!route || notice || this.api.config.streamProgress === 'off') {
      return
    }
    const now = Date.now()
    const turn = typeof p.turnId === 'number' ? p.turnId : 0
    let live = this.live.get(external)
    if (!live || live.closed || (turn && live.turn !== turn)) {
      this.stop(`${external}:create`)
      this.stop(`${external}:edit`)
      live = { turn, startedAt: turn || now, text: '', steps: [], closed: false }
      this.live.set(external, live)
    }
    live.text = text(p.text) || live.text
    const steps = stepsOf(p.steps)
    live.steps = steps.length ? steps : live.steps
    const row = state.getProgress(external)
    const key = `${external}:${row ? 'edit' : 'create'}`
    if (!this.timers.has(key)) {
      const wait = row ? Math.max(0, TIMING.edit - (now - row.at)) : TIMING.create
      this.after(key, wait, () => (row ? this.flush(external) : this.create(external)))
    }
  }
  private async create(external: string) {
    const live = this.live.get(external)
    const route = this.api.state.route(external)
    if (!live || live.closed || !route) {
      return
    }
    try {
      const id = await this.api.send(route.channel, `progress:${external}:${live.turn}`, {
        content: renderProgress(live),
        flags: MessageFlags.SuppressNotifications
      })
      const row = { external, turn: live.turn, channel: route.channel, message: id, at: Date.now() }
      this.api.state.setProgress(row)
    } catch {}
  }
  private async flush(external: string) {
    const live = this.live.get(external)
    const row = this.api.state.getProgress(external)
    if (!live || live.closed || !row) {
      return
    }
    try {
      await this.api.edit(row.channel, row.message, { content: renderProgress(live) })
      this.api.state.setProgress({ ...row, at: Date.now() })
    } catch (e) {
      if (gone(e)) {
        await this.clear(external)
      }
    }
  }
  private finish(external: string) {
    const live = this.live.get(external)
    if (live) {
      this.stop(`${external}:create`)
      this.stop(`${external}:edit`)
      live.closed = true
    }
    if (this.api.state.getProgress(external) && !this.timers.has(`${external}:clear`)) {
      this.after(`${external}:clear`, TIMING.fallback, () => this.clear(external))
    }
  }
  async clear(external: string) {
    this.stop(`${external}:create`)
    this.stop(`${external}:edit`)
    this.stop(`${external}:clear`)
    this.live.delete(external)
    const row = this.api.state.getProgress(external)
    if (!row) {
      return
    }
    try {
      await this.api.delete(row.channel, row.message)
      this.api.state.deleteProgress(external)
    } catch {}
  }
  async sweep() {
    for (const row of this.api.state.listProgress()) {
      if (this.live.has(row.external)) {
        continue
      }
      try {
        await this.api.delete(row.channel, row.message)
      } catch {}
      this.api.state.deleteProgress(row.external)
    }
  }
}
