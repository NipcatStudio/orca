import type { AgentJournalItemBody } from '../../shared/agent-session/journal/agent-session-journal-types'
import type { EndedTurnReplies } from './external-conversation-reply-fill'

/** How a retry of the turn is asked, only when one request opened it (or a continuation of one cut
 *  request) and the turn answered no other. A turn that answered several requests gets no retry. */
export function retryAskerOf(
  body: AgentJournalItemBody | undefined,
  stamps: readonly { account: string; deliveryId: string; carried?: readonly string[] }[]
): Pick<EndedTurnReplies, 'askedBy'> {
  const opener = body?.kind === 'message' ? body : undefined
  const claimed = opener?.connectorClaim?.origin
  const one = opener?.connectorDelivery ?? claimed?.[0]
  if (
    !opener ||
    !one ||
    // A carried delivery is another request folded into this one: no single request then.
    one.carried?.length ||
    !stamps.every(
      (stamp) =>
        stamp.account === one.account &&
        stamp.deliveryId === one.deliveryId &&
        !stamp.carried?.length
    )
  ) {
    return {}
  }
  // Orca's own ask, like its continuations: no person's name on it, so the chat never shows it as
  // theirs, and it acts for someone Orca can't name, never the owner.
  const { connectorConversation } = opener
  return {
    askedBy: { origin: 'connector', ...(connectorConversation ? { connectorConversation } : {}) }
  }
}
