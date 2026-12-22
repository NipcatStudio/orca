// The owner's item calls from the phone: the host the route reaches (a paired server's too) reads and
// changes the bot's items. Only a comment carries a request id (where the host takes one), so only a
// comment's Retry is safe after a dropped reply.
import * as z from 'zod'
import {
  BotItemShowEventsReadSchema,
  BotItemShowReadSchema,
  BotItemsListReadSchema,
  type BotItemShowEventsRead,
  type BotItemShowRead,
  type BotItemsListRead
} from '#shared/bots/items/bot-item-schema'
import type { BotItem, BotItemCommentSkill, BotItemStatus } from '#shared/bots/items/bot-items'
import { botItemStatusFields } from '#shared/bots/items/bot-item-status-fields'
import { readHostMethodReply } from '../../host-screen/sidebar-feed/host-sidebar-feed-operations'
import type { RpcClient } from '../../transport/rpc/rpc-client-contract'
import { bindDeferredRpcOperation, defineRpcOperation } from '../../transport/rpc/rpc-operation'
import { rpcResultVariant } from '../../transport/rpc/rpc-operation-result-reader'
import { noteItemsRead } from './needs-you-held-answers'

export {
  commentOnBotItem,
  setBotItemExternalSync,
  setBotItemsStatus,
  snoozeBotItems,
  type BotItemWriteOutcome
} from './bot-item-write-operations'

const itemsList = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.items.owner.list-or-skip',
    method: 'bots.items.owner.list',
    acceptance: 'success-result-or-skip',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-items', z.unknown().pipe(BotItemsListReadSchema))
  })
)

const itemShow = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.items.owner.show-or-skip',
    method: 'bots.items.owner.show',
    acceptance: 'success-result-or-skip',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-item', z.unknown().pipe(BotItemShowReadSchema))
  })
)

const itemShowEvents = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.items.owner.show-events-or-skip',
    method: 'bots.items.owner.show',
    acceptance: 'success-result-or-skip',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-item-events', z.unknown().pipe(BotItemShowEventsReadSchema))
  })
)

const itemsOpened = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.items.owner.opened',
    method: 'bots.items.owner.opened',
    acceptance: 'success-result-or-skip',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant('bot-items-opened', z.unknown())
  })
)

const itemsMark = bindDeferredRpcOperation(
  defineRpcOperation({
    name: 'bots.items.owner.mark',
    method: 'bots.items.owner.mark',
    acceptance: 'success-result-or-skip',
    barrier: 'after-caller-barrier',
    read: rpcResultVariant(
      'bot-items-marked',
      z.object({ marks: z.record(z.string(), z.object({ cleared: z.number().optional() })) })
    )
  })
)

/** One chat goes as `chatId`, which hosts from before `chatIds` read too, as the desktop sends it. */
function botItemsChatScope(
  chatIds: readonly string[] | null
): { chatId: string } | { chatIds: string[] } | Record<string, never> {
  if (chatIds === null) {
    return {}
  }
  return chatIds.length === 1 ? { chatId: chatIds[0]! } : { chatIds: [...chatIds] }
}

/** `message` says why a read failed: the host's refusal or the transport's error, when either gave one. */
type BotItemRead<T> =
  | { kind: 'read'; value: T }
  | { kind: 'failed'; notFound: boolean; message?: string }

/** Open items and a page of closed items, optionally scoped to a group’s rooms. */
export async function readBotItems(
  client: RpcClient,
  botId: string,
  {
    chatIds,
    ...page
  }: {
    chatIds?: readonly string[] | null
    closedCursor?: string
    closedOnly?: boolean
    /** Only Needs you items: no counts, closed items or linked-work joins. */
    needsYouOnly?: boolean
  } = {}
): Promise<BotItemRead<BotItemsListRead>> {
  const noteRead = noteItemsRead()
  try {
    const answer = readHostMethodReply(
      await itemsList.request(client, {
        botId,
        // Rows need no description, done means or close note: the item page reads its own. A host
        // before it ignores this and answers whole.
        summary: true,
        ...page,
        ...botItemsChatScope(chatIds ?? null)
      }),
      itemsList.interpret
    )
    if (answer.kind === 'answered') {
      noteRead(answer.value.items)
    }
    return answer.kind === 'answered'
      ? { kind: 'read', value: answer.value }
      : {
          kind: 'failed',
          notFound: false,
          message: answer.kind === 'failed' ? answer.message : undefined
        }
  } catch (error) {
    return { kind: 'failed', notFound: false, message: error instanceof Error ? error.message : '' }
  }
}

async function readShowReply<T>(
  op: typeof itemShow | typeof itemShowEvents,
  client: RpcClient,
  params: Parameters<typeof itemShow.request>[1]
): Promise<BotItemRead<T>> {
  try {
    const reply = await op.request(client, params)
    if (!reply.ok) {
      return { kind: 'failed', notFound: reply.error.code === 'not_found' }
    }
    const answer = readHostMethodReply(reply, op.interpret)
    return answer.kind === 'answered'
      ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: op's schema matches T.
        { kind: 'read', value: answer.value as T }
      : { kind: 'failed', notFound: false }
  } catch {
    return { kind: 'failed', notFound: false }
  }
}

/** One item by uid: its newest Activity page, events after `after`, or the page before `before`. */
export async function readBotItem(
  client: RpcClient,
  uid: string,
  page: { after: string } | { newest: true; before?: string }
): Promise<BotItemRead<BotItemShowRead>> {
  const noteRead = noteItemsRead()
  const answer = await readShowReply<BotItemShowRead>(itemShow, client, { item: uid, ...page })
  if (answer.kind === 'read') {
    noteRead([answer.value.item])
  }
  return answer
}

/** Events-only page for an item (`loadEarlier` or continuation pages 2+); older hosts ignore `eventsOnly`. */
export const readBotItemEvents = (
  client: RpcClient,
  uid: string,
  page: { after: string } | { newest: true; before: string }
): Promise<BotItemRead<BotItemShowEventsRead>> =>
  readShowReply(itemShowEvents, client, { item: uid, ...page, eventsOnly: true })

const ItemsOpenedReply = z.object({ seenEventId: z.string().optional() })

/** Moves the bot's one seen mark, so the desktop and the phone agree on what is new; the mark it moved
 *  to, or null when the host doesn't say (an older one) or the call failed. */
export async function markBotItemsOpened(client: RpcClient, botId: string): Promise<string | null> {
  try {
    const answer = readHostMethodReply(
      await itemsOpened.request(client, { botId }),
      itemsOpened.interpret
    )
    const reply = answer.kind === 'answered' ? ItemsOpenedReply.safeParse(answer.value) : null
    return reply?.success ? (reply.data.seenEventId ?? null) : null
  } catch {
    return null
  }
}

/** Clears an item from every device's Activity through `event`; a host that doesn't take it from phones refuses. */
export async function clearBotItemOnHost(
  client: RpcClient,
  params: { botId: string; uid: string; event: number }
): Promise<boolean> {
  try {
    const reply = await itemsMark.request(client, {
      botId: params.botId,
      marks: { [params.uid]: { cleared: params.event } }
    })
    const answer = readHostMethodReply(reply, itemsMark.interpret)
    return (
      answer.kind === 'answered' && (answer.value.marks[params.uid]?.cleared ?? 0) >= params.event
    )
  } catch {
    return false
  }
}
