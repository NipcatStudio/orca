import { MessageFlags } from 'discord.js'
import { externalOf, type Params } from './actions.ts'
import type { Serial } from './config.ts'
import { gone, type Discord } from './discord.ts'
import { safeText } from './markdown.ts'
import { record, text } from './messages.ts'

export type Step = { title: string; status: 'pending' | 'in_progress' | 'completed' }
const TIMING = { create: 1500, edit: 1500, fallback: 45000 } as const
type Phase = 'thinking' | 'tool' | 'answering'
type Live = {
  turn: number
  startedAt: number
  text: string
  steps: Step[]
  closed: boolean
  phase?: Phase
  tail: string
}
const marks: Record<Step['status'], string> = { completed: '✓', in_progress: '▸', pending: '·' }
const phases: Record<Phase, string> = {
  thinking: '🧠 思考中',
  tool: '🛠 执行中',
  answering: '✍️ 生成回复中'
}
const MAX_LINES = 8
const INLINE_STEPS = 4
const phaseOf = (value: unknown): Phase | undefined =>
  value === 'thinking' || value === 'tool' || value === 'answering' ? value : undefined
const clip = (value: string, limit: number) => [...value].slice(0, limit).join('')

function stepsOf(value: unknown): Step[] {
  return (Array.isArray(value) ? value.slice(0, 20).map(record) : []).flatMap((s) => {
    const title = text(s.title).replace(/\s+/g, ' ').trim().slice(0, 120)
    const status = s.status === 'completed' || s.status === 'in_progress' ? s.status : 'pending'
    return title ? [{ title, status }] : []
  })
}
const flatText = (value: unknown, limit: number) =>
  clip(
    safeText(text(value))
      .replace(/\p{Extended_Pictographic}\uFE0F?/gu, '')
      .replace(/\s+/g, ' ')
      .trim(),
    limit
  )
// Every line is Discord subtext so the bubble reads like a transient system notice.
export function renderProgress(live: Live, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - live.startedAt) / 1000))
  const summary = flatText(live.text, 120)
  const tail = live.tail ? flatText(live.tail, 200).replace(/[\\*_~`|]/g, '\\$&') : ''
  const lines = [
    `${live.phase ? phases[live.phase] : '⏳ 处理中'} · ${seconds}s`,
    ...(summary ? [summary] : []),
    ...(tail ? [`*${tail}*`] : [])
  ]
  const steps = (live.steps ?? []).map((s) => `${marks[s.status]} ${flatText(s.title, 120)}`)
  if (steps.length <= INLINE_STEPS) {
    lines.push(...(steps.length ? [steps.join('\u3000')] : []))
  } else {
    const room = MAX_LINES - lines.length
    const shown = steps.length > room ? steps.slice(0, room - 1) : steps
    lines.push(
      ...shown,
      ...(shown.length < steps.length ? [`+${steps.length - shown.length} more`] : [])
    )
  }
  return lines
    .map((line) => `-# ${line}`)
    .join('\n')
    .slice(0, 1900)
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
  async onProgress(p: Params) {
    if (p.kind !== 'turn-progress') {
      return
    }
    await this.track(p)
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
    await this.track(p)
  }
  private async track(p: Params) {
    const external = externalOf(p)
    if (!external) {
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
      live = { turn, startedAt: turn || now, text: '', steps: [], closed: false, tail: '' }
      this.live.set(external, live)
    }
    if (p.kind === 'turn-progress') {
      const phase = phaseOf(p.phase)
      if (phase) {
        live.phase = phase
      }
      live.tail = this.api.config.streamProgress === 'thinking' ? text(p.reasoningTail) : ''
      live.text = text(p.summary) || text(p.toolName) || text(p.text) || live.text
    } else {
      live.text = text(p.text) || live.text
    }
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
