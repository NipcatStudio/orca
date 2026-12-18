import type {
  StructuredAgentSessionHostDeps,
  StructuredAgentSessionHostSession
} from '../../host/structured-agent-session-host-types'
import type { SqlAgentSessionJournal as AgentSessionJournal } from '../../../agent-session-journal/journal-sql-store'
import { AgentSessionRefusalError } from '../../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { AGENT_SESSION_NOT_ATTACHED } from '../../operations/structured-agent-session-mutation-refusals'
import { sendSettlementReading } from '../../delivery/structured-agent-session-send-settlement'
import { readHostStructuredAgentSessionWork } from '../../observations/structured-agent-session-read-work'

export function requireJournal(
  sessions: Map<string, StructuredAgentSessionHostSession>,
  id: string
): AgentSessionJournal {
  const journal = sessions.get(id)?.journal
  if (!journal) {
    throw new AgentSessionRefusalError(AGENT_SESSION_NOT_ATTACHED)
  }
  return journal
}

export function settlementReadingFor(
  sessions: Map<string, StructuredAgentSessionHostSession>,
  deps: () => StructuredAgentSessionHostDeps,
  sessionId: string,
  journal: AgentSessionJournal
) {
  const host = { store: deps().store, sessions: sessions }
  return sendSettlementReading(journal, (operation) =>
    readHostStructuredAgentSessionWork(host, sessionId, operation)
  )
}
