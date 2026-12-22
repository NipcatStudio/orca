import type { z } from 'zod'
import { orchestrationMailNotice } from '#shared/agent-session/journal/agent-session-message-source'
import type { ConnectorAct } from '#shared/rpc-contract/connectors/connector-params'
import type { BotActingTurn } from '../../../bots/access/bot-request-asker'
import { botTurnFor } from '../../../bots/turns/bot-turn-for'
import {
  localReplyAllowed,
  localPostAllowed
} from '../../../external-conversations/local-channel-act-dispatch'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { connectorPostAttempts } from '../../../external-conversations/connector-post-attempts'
import { chatPaneKey } from '../../../external-conversations/external-conversation-chat'
import { sessionCallerOf } from '../../orchestration/addressing/orchestration-caller-identity'
import type { RpcContext } from '../core'
import { ConnectorActError } from './connectors/connector-act-error'
import { noteBotRequestPost } from './orchestration/messaging/bot-request-outcome'

export async function actOnLocalChannel(
  botId: string,
  { localChannel, sessionId, verb, ref, args }: z.infer<typeof ConnectorAct>,
  context: RpcContext,
  turn?: BotActingTurn
) {
  const { runtime } = context
  if (!localChannel) {
    throw new ConnectorActError(
      'connector_invalid_request',
      'Native cards require a local channel.'
    )
  }
  const provider = runtime.getLocalChannelRegistry?.()?.get(localChannel)
  if (!provider) {
    throw new ConnectorActError('connector_not_connected', 'No such local channel on this host.')
  }
  if (
    args.nativeCard &&
    !provider.descriptor?.capabilities.nativeCardFormats?.includes(args.nativeCard.format)
  ) {
    throw new ConnectorActError('connector_invalid_request', 'Unsupported native card format.')
  }
  const turnFor = await botTurnFor(
    runtime,
    sessionId,
    { verifiedSessionId: sessionCallerOf(context.orchestrationCaller)?.sessionId },
    turn
  )
  const target = runtime.parts.bots
    .getExternalConversationSeam()
    ?.replyTarget(chatPaneKey(sessionId))
  if (
    verb === 'reply' &&
    (!target ||
      target.key.source !== localChannel ||
      (target.bot && target.bot.botId !== botId) ||
      !localReplyAllowed(runtime.parts.host.requireStore(), sessionId, target))
  ) {
    throw new ConnectorActError(
      'connector_refused',
      'This turn has no delivery to answer here. Return the result to the coordinating Lane.'
    )
  }
  if (verb === 'post' || (verb === 'reply' && ref)) {
    const opener = getStructuredAgentSessionHost()?.publishedWork(sessionId)?.activeTurnOpener?.body
    const automationRun =
      verb === 'post' &&
      (turn?.automationRun ?? (opener?.kind === 'message' && opener.origin === 'automation-run'))
    const collaborationMail = Boolean(
      turn?.actingOnRequestId ||
      (opener?.kind === 'message' && orchestrationMailNotice(opener.from))
    )
    if (
      !(await localPostAllowed(runtime.parts.host.requireStore(), provider, {
        botId,
        sessionId,
        verb,
        ref,
        target,
        automationRun,
        collaborationMail
      }))
    ) {
      throw new ConnectorActError(
        'connector_refused',
        'Only the Lane answering this direct message may post here. Return the result to the coordinating Lane.'
      )
    }
  }
  const refused =
    verb === 'reply' && target && !args.upload && !args.stage
      ? connectorPostAttempts.attempted(chatPaneKey(sessionId), args.postId, target.key.externalId)
      : undefined
  const answer = await provider.act({
    botId,
    verb,
    ref,
    args,
    turnFor,
    signal: context.signal,
    ...(target?.key.source === localChannel
      ? {
          conversation: target.key,
          turnId: target.turnId,
          ...(target.answerDeliveryId ? { answerDeliveryId: target.answerDeliveryId } : {}),
          ...(target.routeKind ? { routeKind: target.routeKind } : {})
        }
      : {})
  })
  if (!answer.ok && answer.refusal !== 'post_uncertain') {
    refused?.()
  }
  if (verb === 'reply' && answer.ok && target) {
    return { ...answer, result: { ...answer.result, place: target.place } }
  }
  if (verb === 'post' && answer.ok) {
    await noteBotRequestPost(runtime, sessionId, ref).catch((error: unknown) =>
      console.warn('[bots] could not note a post for a bot request', error)
    )
  }
  return answer
}
