import {
  cloudConversation,
  type ConnectorTurnFor
} from '../../shared/connectors/connector-cloud-contract'
import type { ConnectorResult } from '../connector-cloud/connector-cloud-request'
import type { ConnectorReplyBody } from '../connector-cloud/connector-replies'
import type { ConversationKey } from './external-conversation-types'
import type { LocalChannelRegistry } from './local-channel-registry'

/** Dispatches a bot automation run's thread reply locally when registered, else through Orca Cloud. */
export function dispatchThreadReply(
  runtime: {
    getLocalChannelRegistry?: () => Pick<LocalChannelRegistry, 'get'> | null
    getConnectorCloud: () => {
      reply: (body: ConnectorReplyBody) => Promise<ConnectorResult<{ notices?: string[] }>> | null
    } | null
  },
  conversation: ConversationKey,
  replyId: string,
  text: string,
  turnFor: ConnectorTurnFor
): Promise<ConnectorResult<{ notices?: string[] }>> | null {
  const local = runtime.getLocalChannelRegistry?.()?.get(conversation.source) ?? null
  if (local) {
    return local
      .sendReply({
        conversation: { source: conversation.source, externalId: conversation.externalId },
        replyId,
        turnId: Date.now(),
        text,
        turnFor
      })
      .then((sent) =>
        sent.ok
          ? { ok: true as const, value: sent.notices ? { notices: sent.notices } : {} }
          : { ok: false as const, status: sent.status, error: sent.error, retryAfterMs: null }
      )
  }
  const cloudTarget = cloudConversation(conversation)
  return cloudTarget
    ? (runtime
        .getConnectorCloud()
        ?.reply({ replyId, conversation: cloudTarget, turnId: Date.now(), text, turnFor }) ?? null)
    : null
}
