import { agentSessionFailureFact } from '../../shared/agent-session/failures/agent-session-failure'
import { agentSessionFailureWords } from '../../shared/agent-session/failures/agent-session-failure-words'
import type { AgentJournalTurnOutcome } from '../../shared/agent-status/lifecycle/agent-turn-outcome'
import type { AgentJournalRenderItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { RESETS_AT } from './external-conversation-report-continuation.test-fixture'

export function assistantMessageItem(
  turnItemId: string,
  at: number,
  text: string
): Omit<AgentJournalRenderItem, 'revision' | 'sequence'> {
  return {
    itemId: `said-${turnItemId}`,
    observedAt: at,
    body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text }] },
    turnScope: { kind: 'turn', turnItemId }
  }
}

export function usageLimitStatusItem(
  turnItemId: string,
  at: number
): Omit<AgentJournalRenderItem, 'revision' | 'sequence'> {
  return {
    itemId: `limit-${turnItemId}`,
    observedAt: at,
    body: {
      kind: 'status',
      ...agentSessionFailureWords(
        agentSessionFailureFact('usageLimitReached', { usageLimit: { resetsAt: RESETS_AT } }),
        { surface: 'row' }
      )
    }
  }
}

export function turnRecordItem(input: {
  turnItemId: string
  turnId: string
  openerItemId: string
  at: number
  state: 'completed' | 'interrupted'
  outcome?: AgentJournalTurnOutcome
}): Omit<AgentJournalRenderItem, 'revision' | 'sequence'> {
  return {
    itemId: input.turnItemId,
    observedAt: input.at,
    body: {
      kind: 'turn',
      turnId: input.turnId,
      state: input.state,
      ...(input.outcome ? { outcome: input.outcome } : {}),
      startedAt: input.at - 100,
      userItemId: input.openerItemId
    }
  }
}
