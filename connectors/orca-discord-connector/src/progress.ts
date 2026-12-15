import { MessageFlags } from 'discord.js'
import { externalOf, type Params } from './actions.ts'
import type { Serial } from './config.ts'
import { gone, type Discord } from './discord.ts'
import { safeText } from './markdown.ts'
import { record, text } from './messages.ts'

export type Step = { title: string; status: 'pending' | 'in_progress' | 'completed' }
const TIMING = { create: 350, edit: 750, priority: 350, backoff: 1500, fallback: 45000 } as const
type Phase = 'thinking' | 'tool' | 'answering'
type Live = {
  turn: number
  startedAt: number
  text: string
  steps: Step[]
  closed: boolean
  phase?: Phase
  tail: string
  tool?: string
  rendered?: string
  backoffMs?: number
  blockedUntil?: number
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
// Discord.js rate-limit errors carry retryAfter in ms; raw API payloads carry seconds.
function rateLimitMs(e: unknown): number | undefined {
  const raw = record(e)
  const limited =
    raw.status === 429 ||
    raw.code === 429 ||
    text(raw.name) === 'RateLimitError' ||
    /rate.?limit/i.test(text(raw.message))
  if (!limited) {
    return undefined
  }
  const direct = typeof raw.retryAfter === 'number' ? raw.retryAfter : raw.retryAfterMs
  if (typeof direct === 'number') {
    return direct
  }
  const payload = record(raw.rawError)
  return typeof payload.retry_after === 'number' ? payload.retry_after * 1000 : 0
}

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
  due = new Map<string, number>()
  api: Discord
  serial: Serial
  constructor(api: Discord, serial: Serial) {
    this.api = api
    this.serial = serial
  }
  private stop(key: string) {
    clearTimeout(this.timers.get(key))
    this.timers.delete(key)
    this.due.delete(key)
  }
  private after(key: string, ms: number, fn: () => Promise<unknown>) {
    this.stop(key)
    const wait = Math.max(0, ms)
    const timer = setTimeout(() => {
      this.timers.delete(key)
      this.due.delete(key)
      void this.serial.run(fn).catch(() => {})
    }, wait)
    this.timers.set(key, timer)
    this.due.set(key, Date.now() + wait)
  }
  dispose() {
    this.timers.forEach((timer) => clearTimeout(timer))
    this.timers.clear()
    this.due.clear()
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
    this.track(p, external)
  }
  private track(p: Params, external: string) {
    const state = this.api.state
    const route = state.route(external)
    const notice = state.get(`extnotice:${external}`) === '1'
    if (
      !route ||
      notice ||
      state.deleting(route.channel) ||
      this.api.config.streamProgress === 'off'
    ) {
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
    let priority = false
    if (p.kind === 'turn-progress') {
      const phase = phaseOf(p.phase)
      if (phase && phase !== live.phase) {
        priority = true
        live.phase = phase
      }
      const tool = text(p.toolName).trim()
      if (tool && tool !== live.tool) {
        priority = true
        live.tool = tool
      }
      live.tail = this.api.config.streamProgress === 'thinking' ? text(p.reasoningTail) : ''
      live.text = text(p.summary) || text(p.toolName) || text(p.text) || live.text
    } else {
      live.text = text(p.text) || live.text
    }
    const steps = stepsOf(p.steps)
    live.steps = steps.length ? steps : live.steps
    const row = state.getProgress(external)
    if (!row) {
      const key = `${external}:create`
      if (!this.timers.has(key)) {
        const wait =
          live.blockedUntil && live.blockedUntil > now ? live.blockedUntil - now : TIMING.create
        this.after(key, wait, () => this.create(external))
      }
      return
    }
    const key = `${external}:edit`
    const backoff = live.backoffMs ?? 0
    const gap = Math.max(TIMING.edit, backoff)
    const priorityGap = backoff > 0 ? gap : TIMING.priority
    const base = row.at + (priority ? priorityGap : gap)
    const readyAt = Math.max(base, live.blockedUntil ?? 0)
    const wait = Math.max(0, readyAt - now)
    const existing = this.due.get(key)
    if (!this.timers.has(key) || (priority && existing !== undefined && readyAt < existing)) {
      const content = renderProgress(live, now)
      if (content === live.rendered) {
        return
      }
      this.after(key, wait, () => this.flush(external))
    }
  }
  private async create(external: string) {
    const live = this.live.get(external)
    const route = this.api.state.route(external)
    if (!live || live.closed || !route) {
      return
    }
    const content = renderProgress(live)
    try {
      const id = await this.api.send(route.channel, `progress:${external}:${live.turn}`, {
        content,
        flags: MessageFlags.SuppressNotifications
      })
      const row = { external, turn: live.turn, channel: route.channel, message: id, at: Date.now() }
      live.rendered = content
      this.api.state.setProgress(row)
    } catch (e) {
      this.backoff(`${external}:create`, live, e, () => this.create(external))
    }
  }
  private backoff(key: string, live: Live, e: unknown, retry: () => Promise<unknown>): void {
    const retryAfterMs = rateLimitMs(e)
    if (retryAfterMs === undefined || live.closed) {
      return
    }
    const delay = Math.max(retryAfterMs, TIMING.backoff)
    live.backoffMs = delay
    live.blockedUntil = Date.now() + delay
    this.after(key, delay, retry)
  }
  private async flush(external: string) {
    const live = this.live.get(external)
    const row = this.api.state.getProgress(external)
    if (!live || live.closed || !row) {
      return
    }
    const content = renderProgress(live)
    if (content === live.rendered) {
      return
    }
    try {
      await this.api.edit(row.channel, row.message, { content })
      live.rendered = content
      this.api.state.setProgress({ ...row, at: Date.now() })
    } catch (e) {
      if (gone(e)) {
        await this.clear(external)
        return
      }
      this.backoff(`${external}:edit`, live, e, () => this.flush(external))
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
  cancel(external: string) {
    this.stop(`${external}:create`)
    this.stop(`${external}:edit`)
    this.stop(`${external}:clear`)
    this.live.delete(external)
  }
  async clear(external: string) {
    this.cancel(external)
    const row = this.api.state.getProgress(external)
    if (!row || this.api.state.deleting(row.channel)) {
      return
    }
    try {
      await this.api.delete(row.channel, row.message)
      this.api.state.deleteProgress(external)
    } catch {}
  }
  async sweep() {
    for (const row of this.api.state.listProgress()) {
      if (this.live.has(row.external) || this.api.state.deleting(row.channel)) {
        continue
      }
      try {
        await this.api.delete(row.channel, row.message)
      } catch {}
      this.api.state.deleteProgress(row.external)
    }
  }
}
