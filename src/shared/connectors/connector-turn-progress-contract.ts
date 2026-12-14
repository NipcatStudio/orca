// What a running turn is doing now, for a channel that opted into live turn progress: its phase, a
// redacted summary and optional reasoning tail, at most a couple of times per second.
import type { ConnectorTurnActivityStep } from './connector-turn-activity-contract'

export const CONNECTOR_TURN_PROGRESS_LIMITS = {
  maxSummaryChars: 120,
  maxReasoningTailChars: 200,
  // A reasoning message over this many UTF-16 units is omitted rather than redacted partially.
  maxReasoningScanChars: 32_768,
  minGapMs: 1_200
} as const

export type ConnectorTurnProgressMode = 'off' | 'status' | 'thinking'

export type ConnectorTurnProgressPhase = 'thinking' | 'tool' | 'answering'

export type ConnectorTurnProgress = {
  kind: 'turn-progress'
  /** The turn-started `at`, as `activity` and `turn-ended` name it. */
  turnId: number
  phase: ConnectorTurnProgressPhase
  /** Core clock; the channel need not trust its own for elapsed time. */
  at: number
  elapsedMs: number
  summary?: string
  toolName?: string
  /** Only when the watch asked for `progress: 'thinking'`: one redacted line, tail ≤200 code points. */
  reasoningTail?: string
  steps?: ConnectorTurnActivityStep[]
}
