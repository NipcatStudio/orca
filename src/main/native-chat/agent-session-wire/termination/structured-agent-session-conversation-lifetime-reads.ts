import type { StructuredAgentSessionConversationLifetimeHost } from './structured-agent-session-conversation-lifetime-host'
import type { AgentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { agentSessionRefusalError } from '../../../../shared/agent-session/failures/agent-session-wire-refusals'

type LifetimeDeps = ReturnType<StructuredAgentSessionConversationLifetimeHost['context']>['deps']

export function hasOpenDispatch(deps: () => LifetimeDeps, sessionId: string): boolean {
  const record = deps().store.getConversation(sessionId)
  return record !== null && deps().hasOpenDispatch?.(record) === true
}

export function providerHoldsDispatch(deps: () => LifetimeDeps, sessionId: string): boolean {
  return deps().adapter.holdsDispatch?.(sessionId) === true
}

export function missingRecord(): AgentSessionRefusalError {
  return agentSessionRefusalError('agent_session_identity_required', { reason: 'recordMissing' })
}
