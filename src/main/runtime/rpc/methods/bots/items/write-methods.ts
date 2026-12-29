// `bots.items.*` writes: only from a bot's own chat on this host, authored by that bot.
import { botWorkChoiceTexts } from '#shared/bots/settings/bot-work-choice-texts'
import {
  BotItemsAdd,
  BotItemsCancel,
  BotItemsComment,
  BotItemsDone,
  BotItemsLink,
  BotItemsSet
} from '../../../../../../shared/rpc-contract/bots-items-params'

import { botItemAskAdvice } from '../../../../../../shared/bots/items/bot-item-ask-advice'
import { linksOutsideLinkedChains } from '../../../../../bots/items/bot-item-dispatch-facts'
import { defineMethod, type RpcContext } from '../../../core'
import { addItem } from './items-add'
import { itemRecipientChatId } from '../../../../../bots/bot-lane-mail'
import { admitBotItemFiles } from './bot-files'
import { BotItemError } from '../../../../../bots/items/bot-item-error'
import { closeFinishedBotChat } from '../../../../../bots/chats/bot-finished-chat-close'
import { scheduleBotTempChatArchiveForItems } from '../../../../../bots/chats/bot-temp-chat-archive'
import { assertBotItemSetInput } from '../../../../../bots/items/bot-items-edits'
import { assertBotItemVersion } from '../../../../../bots/items/bot-item-version'
import {
  assertBotItemAttach,
  assertBotItemOwnerWrite
} from '../../../../../bots/items/bot-items-tables'
import {
  assertBotItemLinkRoom,
  uniqueBotItemLinks
} from '../../../../../bots/items/bot-items-input'
import { commentAsMaker, requireMakerCommentChat } from './maker-comment'
import { runtimeChatHost } from '../../../../../external-conversations/external-conversation-chat'
import { getStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { closingChatActsFor } from './close-acts-for'
import { checkBotItemCloseGuard } from './close-guard'
import { shouldSuppressSlackOriginAsk } from '../../orchestration/messaging/bot-turn-origin'
import {
  linkedAutomationFacts,
  lostItemOf,
  parseWritableItemLink,
  resolveItem,
  startersOf,
  writeResult,
  maybeSuppressSlackOriginCard,
  resolveAuthorizedItemLane,
  writeBotItemWithOptionalLane,
  writerOf
} from './write-support'

const ADD = defineMethod({
  name: 'bots.items.add',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'refused' },
  params: BotItemsAdd,
  handler: addItem
})

const SET = defineMethod({
  name: 'bots.items.set',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'refused' },
  params: BotItemsSet,
  handler: async (params, context) => {
    const writer = writerOf(params, context)
    const store = context.runtime.botItems.store()
    const item = await resolveItem(store, params.item, () => lostItemOf(context, writer.bot))
    const lane = resolveAuthorizedItemLane(
      context,
      writer,
      item,
      params.lane,
      params.callerSessionId
    )
    const { expectedVersion, title, description, doneMeans, status, note, reason, force } = params
    let { comment, ask } = params
    if (params.files?.length && !comment?.trim() && !ask) {
      throw new BotItemError('invalid_argument', '--file goes with --comment. Nothing was posted.')
    }
    const closing = status === 'done' || status === 'canceled'
    if (params.files?.length || expectedVersion !== undefined || closing) {
      // Refuse stale/invalid writes before admitting files or calling GitHub. The transaction checks again.
      assertBotItemSetInput({ ...params, comment, ask })
      assertBotItemOwnerWrite(item, writer.actor, status)
      assertBotItemVersion(item, expectedVersion)
    }
    const closeGuard = closing
      ? await checkBotItemCloseGuard({ context, writer, item, to: status, note, reason, force })
      : {}
    // With an ask, the files go under its own context; its comment is the host's rendering of it.
    const words = ask ? (ask.context ?? '') : (comment ?? '')
    const attached = await admitBotItemFiles(context, item, words, params.files)
    if (ask && params.files?.length) {
      ask = { ...ask, ...(attached.text ? { context: attached.text } : {}) }
    } else if (!ask && comment !== undefined) {
      comment = attached.text
    }
    const images = attached.images.length > 0 ? attached.images : undefined
    // Asked by the item's own thread chat while its thread's turn ran, the owner's answer, mailed to
    // that chat, goes back to that thread. Home Chat, which the bot's direct messages share with its
    // owner in Orca, keeps it in Orca, as does an ask about another chat's item.
    const asked =
      ask &&
      writer.source.kind === 'thread' &&
      writer.actor.chatId === item.chatId &&
      context.runtime
        .getExternalConversationSeam()
        ?.conversationTurn(runtimeChatHost(context.runtime), writer.sessionId)
        ? { askedInConversation: writer.sessionId }
        : {}
    // The chat's open async question rides this ask, so the owner's answer here settles it there.
    const chat = ask
      ? getStructuredAgentSessionHost()?.readStatusSummary(writer.sessionId)
      : undefined
    const awaited = chat?.awaitsAnswer && chat.awaitsQuestion?.itemId
    const chatQuestion = awaited
      ? { chatQuestion: { sessionId: writer.sessionId, itemId: awaited } }
      : {}
    const slackCard = await maybeSuppressSlackOriginCard(
      context,
      writer,
      store,
      item,
      status,
      ask !== undefined || Boolean(comment?.trim()),
      shouldSuppressSlackOriginAsk
    )
    const targetChatId = itemRecipientChatId(context.runtime, item)
    const changes = {
      ...(closing ? { closedFor: await closingChatActsFor(context, writer, item.uid) } : {}),
      ...(targetChatId !== undefined ? { targetChatId } : {}),
      expectedVersion,
      title,
      description,
      doneMeans,
      externalSync: params.externalSync,
      status,
      note,
      reason,
      force,
      ...closeGuard,
      comment,
      ask,
      images,
      ...asked,
      ...chatQuestion,
      ...slackCard
    }
    const defined = Object.fromEntries(
      Object.entries(changes).filter(([, value]) => value !== undefined)
    )
    const outcome = await writeBotItemWithOptionalLane(
      context,
      writer,
      store,
      item,
      lane,
      defined,
      expectedVersion
    )
    const result = await writeResult(context, outcome, writer)
    if (closing && !outcome.unchanged) {
      void closeFinishedBotChat(context.runtime, item.ownerBotId, item.chatId, 'task').catch(
        (error: unknown) => console.warn('[bots] could not close finished task chat', error)
      )
      await scheduleBotTempChatArchiveForItems(context.runtime, {
        items: [{ uid: item.uid, chatId: item.chatId, ownerBotId: item.ownerBotId }]
      })
    }
    if ((status !== undefined || params.lane !== undefined) && !closing && !outcome.unchanged) {
      await scheduleBotTempChatArchiveForItems(context.runtime, {
        items: [{ uid: item.uid, chatId: item.chatId, ownerBotId: item.ownerBotId }]
      })
    }
    // A tip back to the bot when its ask may be hard to read; the ask is already posted as written.
    const wrote = outcome.asked || Boolean(comment?.trim()) || ask !== undefined
    const { needsYouTip: tip } = botWorkChoiceTexts(
      context.runtime.bots.workChoices(writer.bot)
    ).questions
    const advice =
      status === 'needs_you' && result.eventId !== null && !result.advice && wrote
        ? tip
          ? { codes: [], tip }
          : botItemAskAdvice({ comment, ask })
        : null
    return advice ? { ...result, advice } : result
  }
})

const COMMENT = defineMethod({
  name: 'bots.items.comment',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'refused' },
  params: BotItemsComment,
  handler: async (params, context) => {
    const writer = writerOf(params, context)
    const store = context.runtime.botItems.store()
    const item = await resolveItem(store, params.item, () => lostItemOf(context, writer.bot))
    const isMaker = item.ownerBotId !== writer.bot.id && item.madeBy?.botId === writer.bot.id
    if (params.files?.length && !isMaker && item.ownerBotId !== writer.bot.id) {
      assertBotItemOwnerWrite(item, writer.actor)
    }
    // Validate a `--for` maker's destination before admitting files so a closed chat claims nothing.
    const makerChat = isMaker ? await requireMakerCommentChat(context.runtime, item) : undefined
    const { text, images } = await admitBotItemFiles(
      context,
      item,
      params.text,
      params.files,
      makerChat
    )
    const targetChatId = itemRecipientChatId(context.runtime, item)
    const outcome = isMaker
      ? await commentAsMaker(context, writer, item, text, images, makerChat)
      : await store.comment(item.uid, text, writer.actor, images, Date.now(), targetChatId)
    return writeResult(context, outcome, writer)
  }
})

async function closeBotItem(
  context: RpcContext,
  params: {
    item: string
    bot?: string
    callerSessionId?: string
    note?: string
    reason?: string
    force?: boolean
  },
  to: 'done' | 'canceled'
) {
  const writer = writerOf(params, context)
  const store = context.runtime.botItems.store()
  const item = await resolveItem(store, params.item, () => lostItemOf(context, writer.bot))
  const { note, reason, force } = params
  const guard = await checkBotItemCloseGuard({ context, writer, item, to, note, reason, force })
  const actsFor = await closingChatActsFor(context, writer, item.uid)
  const targetChatId = itemRecipientChatId(context.runtime, item)
  const options = {
    ...(force ? { force: true } : {}),
    ...(to === 'done' && reason !== undefined ? { reason } : {}),
    ...(targetChatId !== undefined ? { targetChatId } : {}),
    ...guard
  }
  const outcome = await store.close(
    item.uid,
    to,
    to === 'done' ? note : reason,
    writer.actor,
    actsFor,
    Date.now(),
    options
  )
  const result = await writeResult(context, outcome, writer)
  if (!outcome.unchanged) {
    void closeFinishedBotChat(context.runtime, item.ownerBotId, item.chatId, 'task').catch(
      (error: unknown) => console.warn('[bots] could not close finished task chat', error)
    )
    await scheduleBotTempChatArchiveForItems(context.runtime, {
      items: [{ uid: item.uid, chatId: item.chatId, ownerBotId: item.ownerBotId }]
    })
  }
  return result
}

const DONE = defineMethod({
  name: 'bots.items.done',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'refused' },
  params: BotItemsDone,
  handler: (params, context) => closeBotItem(context, params, 'done')
})

const CANCEL = defineMethod({
  name: 'bots.items.cancel',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'refused' },
  params: BotItemsCancel,
  handler: (params, context) => closeBotItem(context, params, 'canceled')
})

const LINK = defineMethod({
  name: 'bots.items.link',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'refused' },
  params: BotItemsLink,
  handler: async (params, context) => {
    const writer = writerOf(params, context)
    const store = context.runtime.botItems.store()
    const item = await resolveItem(store, params.item, () => lostItemOf(context, writer.bot))
    const db = context.runtime.getOrchestrationDb()
    const requested = params.refs.map((ref) => parseWritableItemLink(ref, item.number))
    const startedBy: Record<string, string | null> =
      item.ownerBotId === writer.bot.id
        ? {}
        : startersOf(db, requested, context.runtime.bots.list())
    // Every worker named is checked, one already linked too, so a mixed call fails whole.
    assertBotItemAttach(item, writer.actor, requested, (id) => startedBy[id] ?? null)
    // A step of a follow-up chain the item already links is that worker again: no second link.
    const held = await store.links(item.uid)
    const links = linksOutsideLinkedChains(db, held, requested)
    if (params.check) {
      // The write's own bound, so nothing is created that can't link.
      assertBotItemLinkRoom(held.length, uniqueBotItemLinks(links, held).length)
      return null
    }
    const outcome = await store.link(
      item.uid,
      links,
      writer.actor,
      startedBy,
      Date.now(),
      linkedAutomationFacts(context.runtime, links),
      itemRecipientChatId(context.runtime, item)
    )
    const result = await writeResult(context, outcome, writer)
    if (!outcome.unchanged) {
      await scheduleBotTempChatArchiveForItems(context.runtime, {
        items: [{ uid: item.uid, chatId: item.chatId, ownerBotId: item.ownerBotId }]
      })
    }
    return result
  }
})

export const BOT_ITEMS_WRITE_METHODS = [ADD, SET, COMMENT, DONE, CANCEL, LINK]
