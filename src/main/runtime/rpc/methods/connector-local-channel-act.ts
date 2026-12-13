import type { z } from 'zod'
import type { ConnectorAct } from '../../../../shared/rpc-contract/connectors/connector-params'
import type { BotActingTurn } from '../../../bots/bot-request-asker'
import { botTurnFor } from '../../../bots/bot-turn-for'
import { chatPaneKey } from '../../../external-conversations/external-conversation-chat'
import { sessionCallerOf } from '../../orchestration/addressing/orchestration-caller-identity'
import type { RpcContext } from '../core'
import { ConnectorActError } from './connector-act-error'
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
  const target = runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(sessionId))
  const turnFor = await botTurnFor(
    runtime,
    sessionId,
    { verifiedSessionId: sessionCallerOf(context.orchestrationCaller)?.sessionId },
    turn
  )
  const answer = await provider.act({
    botId,
    verb,
    ref,
    args,
    turnFor,
    signal: context.signal,
    ...(target?.key.source === localChannel
      ? { conversation: target.key, turnId: target.turnId }
      : {})
  })
  if (verb === 'post' && answer.ok) {
    await noteBotRequestPost(runtime, sessionId, ref).catch((error: unknown) =>
      console.warn('[bots] could not note a post for a bot request', error)
    )
  }
  return answer
}
