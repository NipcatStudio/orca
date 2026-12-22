import type { OrcaRuntimeService } from '../../../orca-runtime'
import { requireStructuredHost } from '../../../../bots/chats/bot-chat-session'

/** Whether the chat's running turn answered a message of `conversation`, checked on the journal
 *  reader (opener first, stopping at the first matching steer); false when no turn runs. */
export async function runningTurnAnswersConversation(
  runtime: OrcaRuntimeService,
  sessionId: string,
  conversation: { source: string; externalId: string }
): Promise<boolean> {
  const host = await requireStructuredHost(runtime)
  const turn = host.publishedWork(sessionId)?.activeTurn
  if (!turn) {
    return false
  }
  const reads = await host.journalReads(sessionId)
  return reads.turnAnswersConversation(turn.turnId, conversation)
}
