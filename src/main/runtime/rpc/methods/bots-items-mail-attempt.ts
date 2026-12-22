import type { Bot } from '#shared/bot-types'
import type { BotItemNoteBy } from '#shared/bots/items/bot-item-note'
import type { BotItemActor } from '#shared/bots/items/bot-items'
import type { OrcaRuntimeService } from '../../orca-runtime'
import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import type { BotItemMail } from '../../../bots/items/bot-items-schema'
import * as z from 'zod'
import { lazyZodSchema } from '#shared/schema/lazy-zod-schema'
import { botItemEventId } from '#shared/bots/items/bot-items'
import { BOT_ITEM_MAIL_ID_PREFIX } from '#shared/bots/items/bot-item-note-runs'
import { BOT_ITEM_MAIL_SENDER } from '#shared/bots/items/bot-item-mail-sender'
import {
  BotItemMailNotInserted,
  type BotItemDelivery,
  type BotItemMailResult
} from '../../../bots/items/bot-item-owed-mail'

export type LaneHandoff = {
  cursor: { itemVersion: number; lastEventId: string }
  admit: () => void
}
export type MailAttempt = {
  runtime: OrcaRuntimeService
  owed: BotItemMail
  id: string
  resolveSelfEcho: (recipientSessionId: string | null | undefined) => boolean
  handoff?: LaneHandoff
  insert: (message: Parameters<OrchestrationDb['messages']['insertMessage']>[0]) => void
}

const notedSelfEchoes = new WeakMap<object, Set<string>>()

export function botItemMailId(eventId: number): string {
  return `${BOT_ITEM_MAIL_ID_PREFIX}${botItemEventId(eventId)}`
}

/** Who a mailed change's note names: the owner, the bot's chat that made it ('other-chat' once
 *  that chat is gone), or another agent. */
export function botItemNoteBy(
  runtime: OrcaRuntimeService,
  bot: Bot,
  actor: BotItemActor | undefined
): BotItemNoteBy {
  if (actor?.kind === 'owner') {
    return 'owner'
  }
  if (actor?.kind !== 'bot') {
    return 'other-chat'
  }
  if (actor.botId !== bot.id) {
    return 'other-agent'
  }
  const items = runtime.parts.bots.botItems
  const source = items.chatSource(bot, actor.chatId, (id) => items.chatRootOf(id), null)
  const chat = items.owningChat({ chatId: actor.chatId, ownerBotId: bot.id, source })
  if (chat.gone) {
    return 'other-chat'
  }
  const home = chat.kind === 'home' ? { home: true as const } : {}
  return { kind: 'chat', chatId: chat.id, title: chat.title, ...home }
}

const ItemMailPayload = lazyZodSchema(() =>
  z.object({
    laneHandoff: z.never().optional(),
    botItems: z.array(z.object({ uid: z.string(), eventId: z.string(), kind: z.string() })).min(1)
  })
)

/** A message id names only its original first event. Only the payload proves membership. */
function recordedEvents(db: OrchestrationDb, mail: BotItemDelivery): ReadonlySet<number> {
  const events = mail.actionEvents ?? mail.changes.map(({ event }) => event)
  const cached = mail.receipts?.get(events)
  if (cached) {
    return cached
  }
  const members = new Map(events.map((event) => [botItemEventId(event.id), event]))
  const covered = new Set<number>()
  for (const [first, event] of members) {
    const message = db.inbox.getMessageById(botItemMailId(event.id))
    if (!message) {
      continue
    }
    if (message.from_handle !== BOT_ITEM_MAIL_SENDER || !message.payload) {
      throw new Error('Cannot verify item mail sender or payload')
    }
    const { botItems } = ItemMailPayload.parse(JSON.parse(message.payload))
    if (botItems[0]?.eventId !== first) {
      throw new Error('Item mail does not match its first event')
    }
    for (const item of botItems) {
      const member = members.get(item.eventId)
      if (!member || member.itemUid !== item.uid || member.kind !== item.kind) {
        throw new Error('Item mail does not match its write')
      }
      covered.add(member.id)
    }
  }
  mail.receipts?.set(events, covered)
  return covered
}

function receiptResult(db: OrchestrationDb, mail: BotItemDelivery): BotItemMailResult {
  const covered = recordedEvents(db, mail)
  const count = mail.changes.filter(({ event }) => covered.has(event.id)).length
  return count === mail.changes.length || (count > 0 && covered)
}

function safeChatRoot(
  runtime: OrcaRuntimeService,
  chatId: string | null | undefined
): string | null {
  const trimmed = chatId?.trim()
  if (!trimmed) {
    return null
  }
  try {
    const root = runtime.parts.bots.botItems?.chatRootOf?.(trimmed)?.trim()
    return root && root.length > 0 ? root : null
  } catch {
    return null
  }
}

export function isSameSessionSelfEcho(
  runtime: OrcaRuntimeService,
  botId: string,
  changes: BotItemMail['changes'],
  recipientSessionId: string | null | undefined
): boolean {
  const recipientRoot = safeChatRoot(runtime, recipientSessionId)
  if (!recipientRoot || changes.length === 0) {
    return false
  }
  return changes.every(({ event }) => {
    if (event.kind === 'reassigned' || event.actor.kind !== 'bot' || event.actor.botId !== botId) {
      return false
    }
    const actorRoot = safeChatRoot(runtime, event.actor.chatId)
    return actorRoot !== null && actorRoot === recipientRoot
  })
}

/** Only a known pre-insert failure can be split into new batches by the outbox. */
export async function attemptBotItemMail(
  runtime: OrcaRuntimeService,
  owed: BotItemDelivery,
  handoff: LaneHandoff | undefined,
  deliver: (attempt: MailAttempt) => Promise<boolean>
): Promise<BotItemMailResult> {
  const db = runtime.parts.orchestration.getOrchestrationDb()
  const id = botItemMailId(owed.id)
  const noteKey = JSON.stringify(owed.changes.map(({ event }) => [event.itemUid, event.id]))
  if (!handoff) {
    const existing = receiptResult(db, owed)
    if (existing) {
      return existing
    }
    if (notedSelfEchoes.get(db)?.has(noteKey)) {
      return true
    }
  }
  let inserting = false
  let selfEcho = false
  const resolveSelfEcho = (recipientSessionId: string | null | undefined): boolean => {
    selfEcho = isSameSessionSelfEcho(runtime, owed.ownerBotId, owed.changes, recipientSessionId)
    return selfEcho
  }
  const insert: MailAttempt['insert'] = (message) => {
    handoff?.admit()
    inserting = true
    db.messages.insertMessage(message)
  }
  try {
    const sent = await deliver({ runtime, owed, id, resolveSelfEcho, insert, handoff })
    if (sent && selfEcho) {
      const seen = notedSelfEchoes.get(db) ?? new Set<string>()
      seen.add(noteKey)
      notedSelfEchoes.set(db, seen)
    }
    return sent
  } catch (error) {
    if (handoff) {
      throw error
    }
    const recorded = receiptResult(db, { ...owed, receipts: undefined })
    if (recorded) {
      console.warn('[bots] item mail recorded before delivery error', error)
      return recorded
    }
    if (inserting || selfEcho) {
      throw error
    }
    throw new BotItemMailNotInserted('Item mail failed before insertion', { cause: error })
  } finally {
    // A lost wake/response must not hide a committed handoff from other windows.
    const item = owed.changes[0]?.item
    if (handoff && inserting && item && db.inbox.getMessageById(id)) {
      runtime.parts.bots.botItems.changed([item])
    }
  }
}
