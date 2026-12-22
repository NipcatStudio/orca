import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import {
  connectorReasoningTail,
  connectorTurnActivityLine
} from '../../shared/connectors/connector-turn-activity-line'
import {
  CONNECTOR_TURN_PROGRESS_LIMITS,
  type ConnectorTurnProgress,
  type ConnectorTurnProgressMode,
  type ConnectorTurnProgressPhase
} from '../../shared/connectors/connector-turn-progress-contract'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import type { NativeChatTaskList } from '../../shared/native-chat/input/task-lists/native-chat-task-list'
import { TurnPlanReader, type TurnPlanState } from './external-conversation-turn-progress-plan'
import type { ConversationPane } from './external-conversation-types'

export type TurnProgressEvent = ConversationPane & ConnectorTurnProgress

type ProgressRow = Pick<AgentStatusIpcPayload, 'state' | 'mainAgent' | 'toolName' | 'toolInput'>
type ProgressLink = {
  link: Pick<ExternalConversationLink, 'source' | 'externalId' | 'paneKey' | 'sessionId'>
  workspace: { worktreeId: string }
}
export type TurnProgressDeps = {
  emit: (event: TurnProgressEvent) => void
  readHookRow: (paneKey: string) => ProgressRow | null
  toldTurn: (paneKey: string) => number | null
  linkedFor: (paneKey: string) => ProgressLink | null
  progressFor?: (source: string) => ConnectorTurnProgressMode
  turnPlan?: (sessionId: string) => Promise<NativeChatTaskList | null>
  observeJournalPublications?: (sessionId: string, observer: () => void) => () => void
  latestRunningMessageText?: (
    sessionId: string,
    role: 'reasoning' | 'assistant',
    maxChars: number
  ) => Promise<string>
  now?: () => number
  setTimer?: (run: () => void, delayMs: number) => { cancel: () => void }
}
type ProgressState = TurnPlanState & {
  turnId: number
  source: string
  externalId: string
  sessionId: string
  mode: Exclude<ConnectorTurnProgressMode, 'off'>
  said: string
  at: number
  timer?: { cancel: () => void }
  observer?: { sessionId: string; release: () => void }
  reading: boolean
  readSeq: number
}

/**
 * Tells a channel what a told turn is doing, only for sources that asked for `status` or `thinking`.
 * `status` reads the status row alone; `thinking` also watches the chat's journal publications and
 * reads the newest running message's tail through the core's redaction and tail bound. An unwatched,
 * ended or disposed turn releases its journal observer at once.
 */
export class ConversationTurnProgress {
  private readonly states = new Map<string, ProgressState>()
  private readonly plans: TurnPlanReader

  constructor(private readonly deps: TurnProgressDeps) {
    this.plans = new TurnPlanReader(deps.turnPlan)
  }

  observe(paneKey: string): void {
    const turnId = this.deps.toldTurn(paneKey)
    const linked = turnId === null ? null : this.deps.linkedFor(paneKey)
    const mode = linked ? (this.deps.progressFor?.(linked.link.source) ?? 'off') : 'off'
    if (turnId === null || !linked || mode === 'off') {
      this.forget(paneKey)
      return
    }
    const row = this.deps.readHookRow(paneKey)
    if (!row || (row.mainAgent ?? row).state !== 'working') {
      return
    }
    let state = this.states.get(paneKey)
    if (
      state &&
      (state.turnId !== turnId ||
        state.source !== linked.link.source ||
        state.externalId !== linked.link.externalId ||
        state.sessionId !== linked.link.sessionId ||
        state.mode !== mode)
    ) {
      this.forget(paneKey)
      state = undefined
    }
    state ??= {
      turnId,
      source: linked.link.source,
      externalId: linked.link.externalId,
      sessionId: linked.link.sessionId,
      mode,
      said: '',
      at: -1,
      reading: false,
      readSeq: 0
    }
    this.states.set(paneKey, state)
    if (mode === 'thinking') {
      this.ensureObserver(paneKey, state, linked.link.sessionId)
    } else {
      this.releaseObserver(state)
    }
    this.plans.read({
      paneKey,
      sessionId: linked.link.sessionId,
      turnId,
      row,
      state,
      current: () => this.live(paneKey, state, turnId),
      changed: () => this.observe(paneKey)
    })
    const summary = connectorTurnActivityLine(row.toolName, row.toolInput)?.text
    const toolName = row.toolName?.trim() || undefined
    const now = (this.deps.now ?? Date.now)()
    const wait = state.at < 0 ? 0 : state.at + CONNECTOR_TURN_PROGRESS_LIMITS.minGapMs - now
    if (state.mode === 'status') {
      const phase: ConnectorTurnProgressPhase = toolName ? 'tool' : 'thinking'
      const said = JSON.stringify([phase, summary, toolName, state.steps])
      if (state.said === said) {
        return
      }
      if (wait > 0) {
        return this.schedule(paneKey, state, wait)
      }
      state.at = now
      state.said = said
      return this.emit(linked, state, { turnId, phase, summary, toolName })
    }
    if (wait > 0) {
      return this.schedule(paneKey, state, wait)
    }
    if (!state.reading) {
      state.reading = true
      state.at = now
      void this.emitThinking(paneKey, state, linked, turnId, ++state.readSeq, summary, toolName)
    }
  }

  forget(paneKey: string): void {
    const state = this.states.get(paneKey)
    if (!state) {
      return
    }
    state.readSeq += 1
    state.timer?.cancel()
    state.observer?.release()
    this.states.delete(paneKey)
  }

  forgetSource(source: string): void {
    for (const [paneKey, state] of this.states) {
      if (state.source === source || this.deps.linkedFor(paneKey)?.link.source === source) {
        this.forget(paneKey)
      }
    }
  }

  clear(): void {
    for (const paneKey of this.states.keys()) {
      this.forget(paneKey)
    }
  }

  private async emitThinking(
    paneKey: string,
    state: ProgressState,
    linked: ProgressLink,
    turnId: number,
    seq: number,
    summary: string | undefined,
    toolName: string | undefined
  ): Promise<void> {
    const maxRaw = CONNECTOR_TURN_PROGRESS_LIMITS.maxReasoningScanChars
    const current = (): boolean => state.readSeq === seq && this.live(paneKey, state, turnId)
    const read = async (role: 'reasoning' | 'assistant'): Promise<string> => {
      try {
        return (
          (await this.deps.latestRunningMessageText?.(linked.link.sessionId, role, maxRaw)) ?? ''
        )
      } catch {
        return ''
      }
    }
    try {
      const reasoningTail = connectorReasoningTail(await read('reasoning'))
      if (!current()) {
        return
      }
      let phase: ConnectorTurnProgressPhase = reasoningTail
        ? 'thinking'
        : toolName
          ? 'tool'
          : 'thinking'
      if (!reasoningTail && !toolName) {
        phase = (await read('assistant')).trim() ? 'answering' : 'thinking'
        if (!current()) {
          return
        }
      }
      const said = JSON.stringify([phase, summary, toolName, reasoningTail, state.steps])
      if (state.said === said) {
        return
      }
      state.at = (this.deps.now ?? Date.now)()
      state.said = said
      this.emit(linked, state, { turnId, phase, summary, toolName, reasoningTail })
    } finally {
      state.reading = false
    }
  }

  /** The state still belongs to the pane's live link, turn and requested progress mode. */
  private live(paneKey: string, state: ProgressState, turnId: number): boolean {
    const linked = this.deps.linkedFor(paneKey)
    return (
      this.states.get(paneKey) === state &&
      this.deps.toldTurn(paneKey) === turnId &&
      linked?.link.source === state.source &&
      linked.link.externalId === state.externalId &&
      linked.link.sessionId === state.sessionId &&
      (this.deps.progressFor?.(state.source) ?? 'off') === state.mode
    )
  }

  private emit(
    linked: ProgressLink,
    state: ProgressState,
    fields: {
      turnId: number
      phase: ConnectorTurnProgressPhase
      summary?: string
      toolName?: string
      reasoningTail?: string
    }
  ): void {
    const at = (this.deps.now ?? Date.now)()
    const { turnId, phase, summary, toolName, reasoningTail } = fields
    this.deps.emit({
      kind: 'turn-progress',
      turnId,
      phase,
      at,
      elapsedMs: Math.max(0, at - turnId),
      ...(summary ? { summary } : {}),
      ...(toolName ? { toolName } : {}),
      ...(reasoningTail ? { reasoningTail } : {}),
      ...(state.steps ? { steps: state.steps } : {}),
      conversation: { source: linked.link.source, externalId: linked.link.externalId },
      worktreeId: linked.workspace.worktreeId,
      paneKey: linked.link.paneKey
    })
  }

  private schedule(paneKey: string, state: ProgressState, wait: number): void {
    if (state.timer) {
      return
    }
    const run = (): void => {
      state.timer = undefined
      this.observe(paneKey)
    }
    const timer = this.deps.setTimer
      ? this.deps.setTimer(run, wait)
      : (() => {
          const handle = setTimeout(run, wait)
          handle.unref?.()
          return { cancel: () => clearTimeout(handle) }
        })()
    state.timer = { cancel: () => timer.cancel() }
  }

  private ensureObserver(paneKey: string, state: ProgressState, sessionId: string): void {
    if (state.observer?.sessionId === sessionId) {
      return
    }
    state.observer?.release()
    const subscribe = this.deps.observeJournalPublications
    try {
      const release = subscribe?.(sessionId, () => this.observe(paneKey))
      state.observer = release ? { sessionId, release } : undefined
    } catch {
      state.observer = undefined
    }
  }

  private releaseObserver(state: ProgressState): void {
    const observer = state.observer
    state.observer = undefined
    observer?.release()
  }
}
