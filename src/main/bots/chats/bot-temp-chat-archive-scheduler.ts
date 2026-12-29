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
const MAX_PENDING_BOT_IDS = 50

type Continuation = {
  botIds: readonly string[]
  cursor: BotTempChatArchiveCursor
}

type SchedulerState = {
  runtime: OrcaRuntimeService
  maxCandidates: number
  maxRecords: number
  minIntervalMs: number
  running: boolean
  pendingFull: boolean
  pendingChatIds: Set<string>
  pendingBotIds: Set<string>
  continuations: Continuation[]
  timer: ReturnType<typeof setTimeout> | null
  lastStartedAt: number
  fullCursor: BotTempChatArchiveCursor | null
  idleWaiters: (() => void)[]
}

type SchedulerClosure = BotTempChatArchiveScheduler & {
  state: SchedulerState
}

const schedules = new WeakMap<OrcaRuntimeService, SchedulerClosure>()

function hasWork(state: SchedulerState): boolean {
  return (
    state.running ||
    state.pendingFull ||
    state.pendingChatIds.size > 0 ||
    state.pendingBotIds.size > 0 ||
    state.continuations.length > 0 ||
    state.fullCursor !== null ||
    state.timer !== null
  )
}

function settleIdle(state: SchedulerState): void {
  if (hasWork(state)) {
    return
  }
  for (const resolve of state.idleWaiters.splice(0)) {
    resolve()
  }
}

type CombinedResult = {
  archived: string[]
  restored: string[]
  nextCursor?: BotTempChatArchiveCursor
}

function combineResult(total: CombinedResult, result: BotTempChatArchiveResult): void {
  total.archived.push(...result.archived)
  total.restored.push(...result.restored)
  if (result.nextCursor !== undefined) {
    total.nextCursor = result.nextCursor
  }
}

function clearWork(state: SchedulerState): void {
  state.pendingFull = false
  state.pendingChatIds.clear()
  state.pendingBotIds.clear()
  state.continuations.length = 0
  state.fullCursor = null
}

async function runScheduledPass(state: SchedulerState): Promise<void> {
  const { runtime } = state
  const host = getStructuredAgentSessionHost()
  const targeted = [...state.pendingChatIds]
  state.pendingChatIds.clear()
  const botIds = [...state.pendingBotIds]
  state.pendingBotIds.clear()
  const continuation = state.continuations.shift()
  const full = state.pendingFull
  state.pendingFull = false
  if (full) {
    // A new full request restarts from the first record so overflown targets in an already-scanned region are seen.
    state.fullCursor = null
  }
  const combined: CombinedResult = { archived: [], restored: [] }
  try {
    if (!host || host.deps.store.readOnly) {
      clearWork(state)
      return
    }
    if (targeted.length > 0) {
      combineResult(combined, await reconcileBotTempChatArchives(runtime, { chatIds: targeted }))
    }
    if (botIds.length > 0) {
      const result = await reconcileBotTempChatArchives(runtime, {
        botIds,
        maxCandidates: state.maxCandidates,
        maxRecords: state.maxRecords
      })
      combineResult(combined, result)
      if (result.nextCursor !== undefined) {
        state.continuations.push({ botIds: [...botIds], cursor: result.nextCursor })
      }
    }
    if (continuation) {
      const result = await reconcileBotTempChatArchives(runtime, {
        botIds: continuation.botIds,
        maxCandidates: state.maxCandidates,
        maxRecords: state.maxRecords,
        cursor: continuation.cursor
      })
      combineResult(combined, result)
      if (result.nextCursor !== undefined) {
        state.continuations.push({ botIds: continuation.botIds, cursor: result.nextCursor })
      }
    }
    if (full || state.fullCursor) {
      const result = await reconcileBotTempChatArchives(runtime, {
        maxCandidates: state.maxCandidates,
        maxRecords: state.maxRecords,
        ...(full || !state.fullCursor ? {} : { cursor: state.fullCursor })
      })
      state.fullCursor = result.nextCursor ?? null
      combineResult(combined, result)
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
    const pending = hasWork(state)
    if (pending) {
      requestRun(state)
    } else {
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

function requestRun(state: SchedulerState): void {
  if (state.running || state.timer !== null) {
    return
  }
  const wait = Math.max(0, state.minIntervalMs - (Date.now() - state.lastStartedAt))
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
    pendingBotIds: new Set(),
    continuations: [],
    timer: null,
    lastStartedAt: 0,
    fullCursor: null,
    idleWaiters: []
  }
  const schedule = (input: BotTempChatArchiveScheduleOptions = {}): void => {
    const host = getStructuredAgentSessionHost()
    if (!host || host.deps.store.readOnly) {
      settleIdle(state)
      return
    }
    const chatIds = [...new Set(input.chatIds?.filter((id) => id.trim() !== '') ?? [])]
    const botIds = [...new Set(input.botIds?.filter((id) => id.trim() !== '') ?? [])]
    if (chatIds.length === 0 && botIds.length === 0) {
      state.pendingFull = true
    } else {
      if (chatIds.length > 0) {
        const room = Math.max(0, MAX_PENDING_CHAT_IDS - state.pendingChatIds.size)
        for (const id of chatIds.slice(0, room)) {
          state.pendingChatIds.add(id)
        }
        if (chatIds.length > room) {
          state.pendingFull = true
        }
      }
      if (botIds.length > 0) {
        const room = Math.max(0, MAX_PENDING_BOT_IDS - state.pendingBotIds.size)
        for (const id of botIds.slice(0, room)) {
          state.pendingBotIds.add(id)
        }
        if (botIds.length > room) {
          state.pendingFull = true
        }
      }
    }
    requestRun(state)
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
 *  and a truncated scan continues within its own scope until it covers its selected conversations once. */
export function scheduleBotTempChatArchiveReconcile(
  runtime: OrcaRuntimeService,
  options?: BotTempChatArchiveScheduleOptions
): void {
  schedulerFor(runtime).schedule(options)
}
