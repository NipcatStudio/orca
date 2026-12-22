import type { AgentJournalMessageItem } from '#shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionBotContextKeys } from '../../../shared/agent-session/lifecycle/agent-session-record'
import type {
  StructuredAgentSessionTurnContext,
  TurnEndedRows
} from '../../native-chat/agent-session-wire/structured-agent-session-turn-context'
import type { BotHomeFiles } from './bot-preamble'
import type { BotLaunchedRules } from './bot-turn-rules-update'

export type BotWorkNote = (
  sessionId: string,
  message: AgentJournalMessageItem
) => Promise<string | null>

export type BotTurnLaunchOptions = {
  /** False when the static system preamble omitted MEMORY.md so Turn 1 attaches an initial snapshot. */
  memoryDelivered?: boolean
}

export type BotTurnContext = StructuredAgentSessionTurnContext & {
  /** The session's agent started; `delivered` when its instructions carried these files, `resumed`
   *  when it carries on its earlier conversation. */
  launched: (
    sessionId: string,
    botId: string,
    folder: string,
    files: BotHomeFiles,
    delivered: boolean,
    rules: BotLaunchedRules,
    resumed: boolean,
    recordedKeys?: AgentSessionBotContextKeys,
    options?: BotTurnLaunchOptions
  ) => void
  /** A worker in the bot's home started: its turns carry only linked-skills updates. */
  workerLaunched: (
    sessionId: string,
    botId: string,
    section: string | null,
    delivered: boolean
  ) => void
  /** The launch's linked-skills section; `delivered` when its instructions carried it. */
  linkedSkillsLaunched: (sessionId: string, section: string | null, delivered: boolean) => void
  /** Ensures persisted turn hashes are loaded from disk before a resumed launch inspects them. */
  warmPersisted?: () => Promise<void>
}

export type BotFirstRun = {
  /** Whether this session's next turn is in its bot's first run there, so it carries the rules. */
  active: (botId: string, sessionId: string) => boolean
  /** A turn's reply there is final, even with its workers still running; first run ends when a
   *  real turn completes there (`realTurnCompleted`). Null when its bot isn't in first run there. */
  turnReplied: (
    botId: string,
    sessionId: string,
    turnId: string,
    readItems: (since: number | null) => Promise<TurnEndedRows>
  ) => Promise<void> | null
}

export type Held = string | null | undefined
