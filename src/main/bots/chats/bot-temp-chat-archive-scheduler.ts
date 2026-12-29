// Single-flight, coalesced scheduling for temp-chat archive reconciliation.
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type {
  BotTempChatArchiveCursor,
  BotTempChatArchiveResult
} from './bot-temp-chat-archive-reconcile'
import { reconcileBotTempChatArchives } from './bot-temp-chat-archive-reconcile'

export type BotTempChatArchiveScheduleOptions = {
  botIds?: readonly string[]
  chatIds?: readonly string[]
}

export type BotTempChatArchiveSchedulerOptions = {
  maxCandidates?: number
  maxRecords?: number
  minIntervalMs?: number
}

export type BotTempChatArchiveScheduler = {
  schedule: (options?: BotTempChatArchiveScheduleOptions) => void
  /** Resolves when no scheduled pass is running, queued or waiting on its throttle timer. */
  whenIdle: () => Promise<void>
}

const DEFAULT_MAX_CANDIDATES = 100
const DEFAULT_MAX_RECORDS = 400
const DEFAULT_MIN_INTERVAL_MS = 2_000
const MAX_PENDING_CHAT_IDS = 200

type SchedulerState = {
  runtime: OrcaRuntimeService
  maxCandidates: number
  maxRecords: number
  minIntervalMs: number
  running: boolean
  pendingFull: boolean
  pendingChatIds: Set<string>
  timer: ReturnType<typeof setTimeout> | null
  lastStartedAt: number
  cursor: BotTempChatArchiveCursor | null
  continueChain: boolean
  idleWaiters: (() => void)[]
}

type SchedulerClosure = BotTempChatArchiveScheduler & {
  state: SchedulerState
}

const schedules = new WeakMap<OrcaRuntimeService, SchedulerClosure>()

function hasWork(state: SchedulerState): boolean {
  return state.running || state.pendingFull || state.pendingChatIds.size > 0 || state.timer !== null
}

function settleIdle(state: SchedulerState): void {
  if (hasWork(state)) {
    return
  }
  for (const resolve of state.idleWaiters.splice(0)) {
    resolve()
  }
}

function combineResult(
  total: { archived: string[]; restored: string[]; nextCursor?: BotTempChatArchiveCursor },
  result: BotTempChatArchiveResult
): void {
  total.archived.push(...result.archived)
  total.restored.push(...result.restored)
  if (result.nextCursor !== undefined) {
    total.nextCursor = result.nextCursor
  }
}

async function runScheduledPass(state: SchedulerState): Promise<void> {
  const { runtime } = state
  const host = getStructuredAgentSessionHost()
  const targeted = [...state.pendingChatIds]
  state.pendingChatIds.clear()
  const full = state.pendingFull
  state.pendingFull = false
  const combined: {
    archived: string[]
    restored: string[]
    nextCursor?: BotTempChatArchiveCursor
  } = { archived: [], restored: [] }
  try {
    if (host && !host.deps.store.readOnly) {
      if (targeted.length > 0) {
        combineResult(combined, await reconcileBotTempChatArchives(runtime, { chatIds: targeted }))
      }
      if (full) {
        const result = await reconcileBotTempChatArchives(runtime, {
          maxCandidates: state.maxCandidates,
          maxRecords: state.maxRecords,
          ...(state.cursor ? { cursor: state.cursor } : {})
        })
        state.cursor = result.nextCursor ?? null
        combineResult(combined, result)
        if (result.nextCursor !== undefined) {
          state.pendingFull = true
          state.continueChain = true
        } else {
          state.continueChain = false
        }
      }
    }
    if (combined.archived.length > 0 || combined.restored.length > 0) {
      console.info('[bots] temp chat archive reconcile', {
        archived: combined.archived.length,
        restored: combined.restored.length,
        truncated: combined.nextCursor !== undefined
      })
    }
    if (combined.nextCursor !== undefined && host) {
      host.deps.logger.warn('temp chat archive scan reached its per-pass cap', {
        scope: 'bot-temp-chat-archive',
        maxCandidates: state.maxCandidates,
        maxRecords: state.maxRecords,
        nextCursor: combined.nextCursor
      })
    }
  } catch (error: unknown) {
    console.warn('[bots] could not reconcile temp chat archives', error)
  } finally {
    state.running = false
    const pending = state.pendingFull || state.pendingChatIds.size > 0
    if (pending) {
      const immediate = state.continueChain || !state.pendingFull
      requestRun(state, immediate)
    } else {
      state.continueChain = false
      settleIdle(state)
    }
  }
}

function startRun(state: SchedulerState): void {
  if (state.running) {
    return
  }
  state.running = true
  state.lastStartedAt = Date.now()
  void runScheduledPass(state)
}

function requestRun(state: SchedulerState, immediate: boolean): void {
  if (state.running) {
    return
  }
  if (state.timer !== null) {
    if (immediate && !state.pendingFull) {
      clearTimeout(state.timer)
      state.timer = null
      startRun(state)
    }
    return
  }
  const wait = immediate ? 0 : Math.max(0, state.minIntervalMs - (Date.now() - state.lastStartedAt))
  if (wait > 0) {
    const timer = setTimeout(() => {
      state.timer = null
      startRun(state)
    }, wait)
    timer.unref()
    state.timer = timer
    return
  }
  startRun(state)
}

function createScheduler(
  runtime: OrcaRuntimeService,
  options: BotTempChatArchiveSchedulerOptions = {}
): SchedulerClosure {
  const state: SchedulerState = {
    runtime,
    maxCandidates: options.maxCandidates ?? DEFAULT_MAX_CANDIDATES,
    maxRecords: options.maxRecords ?? DEFAULT_MAX_RECORDS,
    minIntervalMs: options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS,
    running: false,
    pendingFull: false,
    pendingChatIds: new Set(),
    timer: null,
    lastStartedAt: 0,
    cursor: null,
    continueChain: false,
    idleWaiters: []
  }
  const schedule = (input: BotTempChatArchiveScheduleOptions = {}): void => {
    const host = getStructuredAgentSessionHost()
    if (!host || host.deps.store.readOnly) {
      settleIdle(state)
      return
    }
    const chatIds = input.chatIds?.filter((id) => id.trim() !== '') ?? []
    if (chatIds.length > 0) {
      for (const id of chatIds.slice(0, MAX_PENDING_CHAT_IDS)) {
        state.pendingChatIds.add(id)
      }
      if (chatIds.length > MAX_PENDING_CHAT_IDS) {
        state.pendingFull = true
      }
    } else {
      state.pendingFull = true
    }
    requestRun(state, state.pendingChatIds.size > 0 && !state.pendingFull)
  }
  return {
    state,
    schedule,
    whenIdle: () =>
      new Promise((resolve) => {
        state.idleWaiters.push(resolve)
        settleIdle(state)
      })
  }
}

function schedulerFor(runtime: OrcaRuntimeService): SchedulerClosure {
  let scheduler = schedules.get(runtime)
  if (!scheduler) {
    scheduler = createScheduler(runtime)
    schedules.set(runtime, scheduler)
  }
  return scheduler
}

/** Builds an isolated scheduler with explicit bounds; callers normally use the runtime singleton. */
export function createBotTempChatArchiveScheduler(
  runtime: OrcaRuntimeService,
  options?: BotTempChatArchiveSchedulerOptions
): BotTempChatArchiveScheduler {
  const { state: _state, ...scheduler } = createScheduler(runtime, options)
  return scheduler
}

/** Resolves once the runtime's scheduled archive reconciliations have settled. */
export function whenBotTempChatArchiveSchedulerIdle(runtime: OrcaRuntimeService): Promise<void> {
  return schedulerFor(runtime).whenIdle()
}

/** Coalesces and throttles archive reconciliation: one pass runs, triggers share a bounded pass,
 *  and a truncated full scan continues until it covers its selected conversations once. */
export function scheduleBotTempChatArchiveReconcile(
  runtime: OrcaRuntimeService,
  options?: BotTempChatArchiveScheduleOptions
): void {
  schedulerFor(runtime).schedule(options)
}
