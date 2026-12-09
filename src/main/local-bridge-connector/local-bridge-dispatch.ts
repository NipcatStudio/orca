import { randomUUID } from 'node:crypto'
import type { Bot } from '../../shared/bot-types'
import type { BotRosterEntry } from '../../shared/bot-roster'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import type { ConversationKey } from '../external-conversations/external-conversation-types'
import { buildBridgeAsker, parseBridgeRequest } from './local-bridge-protocol'
import { resolveBridgeBot } from './local-bridge-seam-events'
import {
  type BridgeTicketRecord,
  type BridgeTicketStore,
  formatBridgeTicketResponse,
  isTerminalTicketStatus
} from './local-bridge-tickets'

export type BridgeDispatchContext = {
  store: BridgeTicketStore
  defaultBotSelector?: string
  isFenced?: () => boolean
  botsEnabled: () => boolean
  listBots: () => readonly Bot[]
  roster?: () => Promise<readonly BotRosterEntry[]>
  getSeam: () => ExternalConversationSeam | null
  getConversationHost: () => ExternalConversationHost
  ensureWatching: (seam: ExternalConversationSeam, host: ExternalConversationHost) => void
}

function bridgeKey(threadId: string): ConversationKey {
  return { source: 'bridge', externalId: threadId }
}

export async function dispatchBridgeRequestLine(
  ctx: BridgeDispatchContext,
  rawLine: string
): Promise<Record<string, unknown>> {
  const parsed = parseBridgeRequest(rawLine)
  if (parsed.kind === 'invalid') {
    return { ok: false, connector: 'orca-native', error: parsed.error }
  }
  const pickBot = (selector?: string) =>
    resolveBridgeBot({
      botsEnabled: ctx.botsEnabled,
      listBots: ctx.listBots,
      defaultBotSelector: ctx.defaultBotSelector,
      selector
    })

  if (parsed.kind === 'ping') {
    return {
      ok: true,
      connector: 'orca-native',
      status: 'done',
      steps: [],
      summary: 'pong',
      bots_enabled: ctx.botsEnabled(),
      bots: ctx.listBots().map((b) => ({
        id: b.id,
        name: b.name,
        agent: b.agent,
        paused: Boolean(b.paused)
      }))
    }
  }
  if (parsed.kind === 'list_bots') {
    const defaultPick = pickBot()
    const roster = ctx.roster ? await ctx.roster().catch(() => null) : null
    const bots =
      roster?.map((e) => ({
        id: e.id,
        name: e.name,
        agent: e.agent,
        paused: Boolean(e.paused),
        specialty: e.specialty ?? null
      })) ??
      ctx.listBots().map((b) => ({
        id: b.id,
        name: b.name,
        agent: b.agent,
        paused: Boolean(b.paused)
      }))
    return {
      ok: true,
      connector: 'orca-native',
      status: 'done',
      bots_enabled: ctx.botsEnabled(),
      default_bot: defaultPick.bot ? { id: defaultPick.bot.id, name: defaultPick.bot.name } : null,
      bots
    }
  }
  if (parsed.kind === 'check_ticket') {
    const ticket = ctx.store.get(parsed.ticketId)
    if (!ticket) {
      return { ok: false, connector: 'orca-native', error: 'unknown_ticket' }
    }
    await ctx.store.waitForSettlement(ticket, parsed.waitMs)
    return formatBridgeTicketResponse(ticket)
  }

  const seam = ctx.getSeam()
  if (!seam || ctx.isFenced?.()) {
    return { ok: false, connector: 'orca-native', error: 'connectors_disabled' }
  }
  const host = ctx.getConversationHost()
  ctx.ensureWatching(seam, host)

  if (parsed.kind === 'cancel_ticket') {
    const ticket = ctx.store.get(parsed.ticketId)
    if (!ticket) {
      return { ok: false, connector: 'orca-native', error: 'unknown_ticket' }
    }
    const delivery = await seam.cancel(
      host,
      bridgeKey(ticket.threadId),
      randomUUID(),
      ticket.turnId ?? undefined
    )
    if (delivery.outcome === 'accepted' && !isTerminalTicketStatus(ticket.status)) {
      ticket.status = 'cancelled'
      ticket.completedAt = Date.now()
      ctx.store.clearActiveForThread(ticket.threadId, ticket.ticketId)
      ctx.store.saveAndNotify(ticket)
    }
    return {
      ...formatBridgeTicketResponse(ticket),
      ok: delivery.outcome === 'accepted',
      connector: 'orca-native',
      delivery
    }
  }
  if (parsed.kind === 'answer_prompt') {
    const ticket = ctx.store.get(parsed.ticketId)
    if (!ticket) {
      return { ok: false, connector: 'orca-native', error: 'unknown_ticket' }
    }
    const answer = parsed.optionId ? { optionId: parsed.optionId } : { text: parsed.text! }
    const delivery = await seam.answer(host, bridgeKey(ticket.threadId), parsed.promptId, answer)
    return {
      ok: delivery.outcome === 'accepted',
      connector: 'orca-native',
      delivery,
      ...(delivery.outcome === 'refused' ? { error: delivery.reason } : {})
    }
  }

  const resolved = pickBot(parsed.botSelector)
  if (!resolved.bot) {
    return { ok: false, connector: 'orca-native', error: resolved.error ?? 'bot_not_found' }
  }
  const bot = resolved.bot
  const ticketId = randomUUID()
  const deliveryId = randomUUID()
  const threadId = parsed.threadId ?? `bridge-${ticketId}`
  const key = bridgeKey(threadId)
  const asker = buildBridgeAsker(parsed.prompt, parsed.caller)
  const ticket: BridgeTicketRecord = {
    ticketId,
    deliveryId,
    threadId,
    target: parsed.target,
    botId: bot.id,
    botName: bot.name,
    action: parsed.action,
    title: parsed.title,
    status: 'queued',
    createdAt: Date.now(),
    explicitReplies: []
  }
  ctx.store.remember(ticket)
  ctx.store.setActiveForThread(threadId, ticketId)

  const existing = parsed.threadId ? seam.linkedChat(key, bot.id) : null
  const delivery = existing
    ? await seam.send(host, key, deliveryId, { text: parsed.prompt, asker })
    : (
        await seam.start(host, key, deliveryId, {
          agent: bot.agent,
          target:
            parsed.target === 'home'
              ? { kind: 'bot-chat', botId: bot.id }
              : { kind: 'bot', botId: bot.id },
          prompt: parsed.prompt,
          asker
        })
      ).initial

  if (delivery.outcome !== 'accepted') {
    ticket.status = 'failed'
    ticket.completedAt = Date.now()
    ticket.error = delivery.reason
    if (delivery.outcome === 'refused' && delivery.failure) {
      ticket.failure = delivery.failure
    }
    ctx.store.clearActiveForThread(threadId, ticketId)
    ctx.store.saveAndNotify(ticket)
    return {
      ok: false,
      connector: 'orca-native',
      status: 'failed',
      ticket_id: ticketId,
      thread_id: threadId,
      bot: bot.name,
      error: delivery.reason
    }
  }
  const linked = seam.linkedChat(key, bot.id)
  if (linked) {
    ticket.sessionId = linked.sessionId
    ticket.paneKey ??= `chat:${linked.sessionId}`
  }
  ctx.store.saveAndNotify(ticket)
  await ctx.store.waitForSettlement(ticket, parsed.waitMs)
  return formatBridgeTicketResponse(ticket)
}
