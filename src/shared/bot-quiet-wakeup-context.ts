import type { AgentJournalItemBody } from './agent-session/journal/agent-session-journal-types'
import {
  isTextBlock,
  type NativeChatBlock,
  type NativeChatMessage
} from './native-chat/native-chat-types'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from './native-chat/transcript/continuation/native-chat-usage-limit-message'

function isUsageLimitContinueBlocks(blocks: readonly NativeChatBlock[]): boolean {
  let text: string | null = null
  for (const block of blocks) {
    if (!isTextBlock(block) || !block.text.trim()) {
      continue
    }
    if (text !== null) {
      return false
    }
    text = block.text.trim()
  }
  return text === NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
}

/** Whether a journal item is a direct person message in Orca chat (never mail, automation, notice,
 *  connector, agent CLI, group room wrapper, or usage-limit auto-continue). */
export function isDirectUserJournalMessage(body: AgentJournalItemBody | null | undefined): boolean {
  return (
    body?.kind === 'message' &&
    body.role === 'user' &&
    body.from === undefined &&
    body.origin === undefined &&
    body.asker === undefined &&
    body.automationRun === undefined &&
    body.memorySource === undefined &&
    body.connectorDelivery === undefined &&
    body.connectorConversation === undefined &&
    body.connectorClaim === undefined &&
    body.typedBy?.by !== 'agent' &&
    !(body.quoted && body.quoted.length > 0) &&
    !isUsageLimitContinueBlocks(body.blocks)
  )
}

/** Whether a rendered transcript row is a direct person message in Orca chat (isomorphic to journal). */
export function isDirectUserNativeChatMessage(message: NativeChatMessage): boolean {
  return (
    message.role === 'user' &&
    message.from === undefined &&
    message.automationRun === undefined &&
    message.orcaNotice === undefined &&
    message.restartContinuation !== true &&
    message.asker === undefined &&
    message.nonDirectUser !== true &&
    !isUsageLimitContinueBlocks(message.blocks)
  )
}

/** Turns containing a direct person message disallow dirty-tail quiet matching. */
export function nativeChatDirectUserTurnKeys(
  rows: readonly NativeChatMessage[],
  turnKeys: readonly (string | undefined)[]
): ReadonlySet<string> {
  const turns = new Set<string>()
  for (let index = 0; index < rows.length; index += 1) {
    const turnKey = turnKeys[index]
    if (turnKey !== undefined && isDirectUserNativeChatMessage(rows[index]!)) {
      turns.add(turnKey)
    }
  }
  return turns
}
