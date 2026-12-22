import * as z from 'zod'
import { botFailureMessage } from '../core/bot-failure-message'
import type {
  BotItem,
  BotItemCommentSkill,
  BotItemExternalSync,
  BotItemStatus
} from '../../../../src/shared/bots/items/bot-items'
import { botItemStatusFields } from '../../../../src/shared/bots/items/bot-item-status-fields'
import { isRpcDeliveryUnknown } from '../../transport/rpc/rpc-delivery-ambiguity'
import { RpcRefusedError } from '../../transport/rpc/rpc-refused-error'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { bindDeferredRpcOperation, defineRpcOperation } from '../../transport/rpc/rpc-operation'
import { rpcResultVariant } from '../../transport/rpc/rpc-operation-result-reader'

const itemComment = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.items.owner.comment',
    method: 'bots.items.owner.comment',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-item-commented', z.unknown())
  })
)

const itemExternalSync = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.items.owner.externalSync',
    method: 'bots.items.owner.externalSync',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-item-sync', z.unknown())
  })
)

const itemsStatus = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.items.owner.status',
    method: 'bots.items.owner.status',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-items-moved', z.unknown())
  })
)

const itemsSnooze = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.items.owner.snooze',
    method: 'bots.items.owner.snooze',
    acceptance: 'require-result-or-throw-message',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-items-snoozed', z.unknown())
  })
)

/** How an owner write went: `unknown` when the connection dropped after sending, so it may have landed. */
export type BotItemWriteOutcome =
  | { kind: 'done'; result?: unknown }
  | { kind: 'refused'; message: string; code?: string }
  | { kind: 'unknown' }
  | { kind: 'not-sent' }

async function write<T>(
  send: () => Promise<T>,
  interpret: (reply: T) => unknown
): Promise<BotItemWriteOutcome> {
  let reply: T
  try {
    reply = await send()
  } catch (error) {
    return isRpcDeliveryUnknown(error) ? { kind: 'unknown' } : { kind: 'not-sent' }
  }
  try {
    return { kind: 'done', result: interpret(reply) }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    return {
      kind: 'refused',
      message: botFailureMessage(err) ?? err.message,
      ...(err instanceof RpcRefusedError ? { code: err.code } : {})
    }
  }
}

export function setBotItemExternalSync(
  client: RpcClient,
  item: BotItem,
  externalSync: BotItemExternalSync
): Promise<BotItemWriteOutcome> {
  return write(
    () =>
      itemExternalSync.request(
        client,
        {
          botId: item.owner.botId,
          item: item.uid,
          expectedVersion: item.version,
          externalSync
        },
        { failWhenDisconnected: true }
      ),
    (reply) => itemExternalSync.interpret(reply)
  )
}

/** `images`: committed attachment store paths on the bot's host; `requestId` only to a host that
 *  takes one. Done carries the host's answer, `{ eventId }`. */
export function commentOnBotItem(
  client: RpcClient,
  uid: string,
  text: string,
  extra: {
    images?: readonly string[]
    requestId?: string
    skills?: readonly BotItemCommentSkill[]
    /** The ask the comment answers; `plain`: it answers none. */
    questionId?: string
    plain?: boolean
    /** The ask's lines this answer skips. */
    skipped?: readonly number[]
  } = {}
): Promise<BotItemWriteOutcome> {
  return write(
    () =>
      itemComment.request(
        client,
        {
          item: uid,
          text,
          ...(extra.images?.length ? { images: [...extra.images] } : {}),
          ...(extra.requestId ? { requestId: extra.requestId } : {}),
          ...(extra.skills?.length ? { skills: [...extra.skills] } : {}),
          ...(extra.questionId ? { questionId: extra.questionId } : {}),
          ...(extra.plain ? { plain: true } : {}),
          ...(extra.skipped?.length ? { skipped: [...extra.skipped] } : {})
        },
        { failWhenDisconnected: true }
      ),
    (reply) => itemComment.interpret(reply)
  )
}

/** One status for any number of items: one mail per chat, so one turn for the bot. `note`: Cancel's
 *  reason, or what Waiting waits on. */
export function setBotItemsStatus(
  client: RpcClient,
  uids: readonly string[],
  status: BotItemStatus,
  note: string | undefined,
  /** The host advertises BOTS_ITEM_CANCEL_NO_REASON_CAPABILITY. */
  cancelTakesNoReason: boolean
): Promise<BotItemWriteOutcome> {
  return write(
    () =>
      itemsStatus.request(
        client,
        { items: [...uids], ...botItemStatusFields(status, note, cancelTakesNoReason) },
        { failWhenDisconnected: true }
      ),
    (reply) => (itemsStatus.interpret(reply), null)
  )
}

/** Snoozes items until `until`, or brings them back with null; no mail. Each carries the newest change
 *  by the bot this phone showed, so the host refuses a snooze over something new. */
export function snoozeBotItems(
  client: RpcClient,
  items: readonly Pick<BotItem, 'uid' | 'othersLastEventId'>[],
  until: number | null
): Promise<BotItemWriteOutcome> {
  return write(
    () =>
      itemsSnooze.request(
        client,
        {
          items: items.map((item) => ({
            item: item.uid,
            othersLastEventId: item.othersLastEventId
          })),
          until
        },
        { failWhenDisconnected: true }
      ),
    (reply) => (itemsSnooze.interpret(reply), null)
  )
}
