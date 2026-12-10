import { randomUUID } from 'node:crypto'
import type { Bot } from '../../shared/bot-types'
import type { BotItem } from '../../shared/bots/bot-items'
import type { BotLaneView } from '../../shared/bots/bot-lanes'
import type { BotRosterEntry } from '../../shared/bot-roster'
import type { ExternalConversationBot } from '../../shared/connectors/external-conversation-link'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import type { ConversationKey } from '../external-conversations/external-conversation-types'
import {
  buildBridgeAsker,
  parseBridgeRequest,
  parseBridgeRequestObject,
  type BridgeConnectorSource,
  type NormalizedBridgeRequest
} from './local-bridge-protocol'
import { dispatchBridgeReadQuery } from './local-bridge-queries'
import { resolveBridgeBot } from './local-bridge-seam-events'
import {
  formatTargetedPrompt,
  resolveBridgeLane,
  type BridgeItemsProvider,
  type BridgeLanesProvider
} from './local-bridge-targets'
import {
  type BridgeMachineInfo,
  type BridgeTicketRecord,
  type BridgeTicketStore,
  formatBridgeTicketResponse,
  isTerminalTicketStatus
} from './local-bridge-tickets'

export type BridgeDispatchContext = {
  store: BridgeTicketStore
  source?: BridgeConnectorSource
  machine?: BridgeMachineInfo
  defaultBotSelector?: string
  isFenced?: () => boolean
  botsEnabled: () => boolean
  listBots: () => readonly Bot[]
  roster?: () => Promise<readonly BotRosterEntry[]>
  listLanes?: BridgeLanesProvider
  items?: BridgeItemsProvider
  getSeam: () => ExternalConversationSeam | null
  getConversationHost: () => ExternalConversationHost
  ensureWatching: (seam: ExternalConversationSeam, host: ExternalConversationHost) => void
}

function conversationKey(threadId: string): ConversationKey {
  return { source: 'bridge', externalId: threadId }
}

function connectorLabel(source: BridgeConnectorSource): string {
  return source === 'gemini_web' ? 'orca-gemini-web' : 'orca-native'
}

export async function dispatchBridgeRequestLine(
  ctx: BridgeDispatchContext,
  rawLine: string
): Promise<Record<string, unknown>> {
  return dispatchBridgeParsedRequest(ctx, parseBridgeRequest(rawLine))
}

export async function dispatchBridgeRequestObject(
  ctx: BridgeDispatchContext,
  request: Record<string, unknown>
): Promise<Record<string, unknown>> {
  return dispatchBridgeParsedRequest(ctx, parseBridgeRequestObject(request))
}

export async function dispatchBridgeParsedRequest(
  ctx: BridgeDispatchContext,
  parsed: NormalizedBridgeRequest
): Promise<Record<string, unknown>> {
  const source: BridgeConnectorSource = ctx.source ?? 'bridge'
  const connector = connectorLabel(source)
  const machineField = ctx.machine ? { machine: ctx.machine } : {}
  if (parsed.kind === 'invalid') {
    return { ok: false, connector, ...machineField, error: parsed.error }
  }
  if (
    parsed.kind === 'ping' ||
    parsed.kind === 'whoami' ||
    parsed.kind === 'list_bots' ||
    parsed.kind === 'list_lanes' ||
    parsed.kind === 'list_items' ||
    parsed.kind === 'get_item'
  ) {
    return dispatchBridgeReadQuery({ ...ctx, source, connector }, parsed)
  }
  if (parsed.kind === 'check_ticket') {
    const ticket = ctx.store.get(parsed.ticketId)
    if (!ticket) {
      return { ok: false, connector, ...machineField, error: 'unknown_ticket' }
    }
    await ctx.store.waitForSettlement(ticket, parsed.waitMs)
    return formatBridgeTicketResponse(ticket)
  }

  const seam = ctx.getSeam()
  if (!seam || ctx.isFenced?.()) {
    return { ok: false, connector, ...machineField, error: 'connectors_disabled' }
  }
  const host = ctx.getConversationHost()
  ctx.ensureWatching(seam, host)

  if (parsed.kind === 'cancel_ticket') {
    const ticket = ctx.store.get(parsed.ticketId)
    if (!ticket) {
      return { ok: false, connector, ...machineField, error: 'unknown_ticket' }
    }
    const delivery = await seam.cancel(
      host,
      conversationKey(ticket.threadId),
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
      connector,
      delivery
    }
  }
  if (parsed.kind === 'answer_prompt') {
    const ticket = ctx.store.get(parsed.ticketId)
    if (!ticket) {
      return { ok: false, connector, ...machineField, error: 'unknown_ticket' }
    }
    const answer = parsed.optionId ? { optionId: parsed.optionId } : { text: parsed.text! }
    const delivery = await seam.answer(
      host,
      conversationKey(ticket.threadId),
      parsed.promptId,
      answer
    )
    return {
      ok: delivery.outcome === 'accepted',
      connector,
      delivery,
      ...(delivery.outcome === 'refused' ? { error: delivery.reason } : {})
    }
  }

  const resolved = resolveBridgeBot({
    botsEnabled: ctx.botsEnabled,
    listBots: ctx.listBots,
    defaultBotSelector: ctx.defaultBotSelector,
    selector: parsed.botSelector
  })
  if (!resolved.bot) {
    return { ok: false, connector, ...machineField, error: resolved.error ?? 'bot_not_found' }
  }
  const bot = resolved.bot
  const lanes =
    parsed.laneSelector || parsed.itemSelector
      ? ctx.listLanes
        ? await ctx.listLanes(bot).catch(() => [])
        : []
      : []

  let resolvedItem: BotItem | undefined
  if (parsed.itemSelector) {
    if (!ctx.items) {
      return { ok: false, connector, ...machineField, error: 'items_unavailable' }
    }
    const detail = await ctx.items.getItem({ bot, selector: parsed.itemSelector, eventsLimit: 0 })
    if (!detail) {
      return {
        ok: false,
        connector,
        ...machineField,
        error: `item_not_found:${parsed.itemSelector}`
      }
    }
    resolvedItem = detail.item
  }

  const effectiveLaneSelector = parsed.laneSelector ?? resolvedItem?.lane?.id
  let resolvedLane: BotLaneView | undefined
  if (effectiveLaneSelector) {
    const lanePick = resolveBridgeLane(lanes, effectiveLaneSelector)
    if (!lanePick.lane) {
      if (parsed.laneSelector) {
        return { ok: false, connector, ...machineField, error: lanePick.error ?? 'lane_not_found' }
      }
    } else {
      resolvedLane = lanePick.lane
    }
  }

  const effectiveTarget =
    parsed.target === 'lane' || (resolvedLane && parsed.target !== 'home' && !parsed.threadId)
      ? 'lane'
      : parsed.target
  const seamTarget: ExternalConversationBot =
    effectiveTarget === 'home'
      ? { kind: 'bot-chat', botId: bot.id }
      : effectiveTarget === 'lane' && resolvedLane
        ? { kind: 'bot-lane', botId: bot.id, laneId: resolvedLane.id, laneSlug: resolvedLane.slug }
        : { kind: 'bot', botId: bot.id }

  const ticketId = randomUUID()
  const deliveryId = randomUUID()
  const threadId =
    parsed.threadId ??
    (source === 'gemini_web' && resolvedLane && resolvedItem
      ? `gemini-web:${bot.id}:${resolvedLane.id}:${resolvedItem.uid}`
      : source === 'gemini_web' && resolvedLane
        ? `gemini-web:${bot.id}:${resolvedLane.id}`
        : `${source === 'gemini_web' ? 'gemini-web' : 'bridge'}-${ticketId}`)
  const key = conversationKey(threadId)
  const finalPrompt = formatTargetedPrompt({
    source,
    machine: ctx.machine,
    bot,
    lane: resolvedLane,
    item: resolvedItem,
    prompt: parsed.prompt
  })
  const placeLabel =
    source === 'gemini_web'
      ? [ctx.machine?.name, resolvedLane?.slug, resolvedItem ? `#${resolvedItem.number}` : null]
          .filter(Boolean)
          .join(' · ') || 'gemini-web'
      : 'mcp-bridge'
  const asker = buildBridgeAsker(
    finalPrompt,
    parsed.caller ?? (source === 'gemini_web' ? 'Gemini Web' : 'MCP Bridge'),
    placeLabel
  )
  const ticket: BridgeTicketRecord = {
    ticketId,
    deliveryId,
    threadId,
    source,
    ...(ctx.machine ? { machine: ctx.machine } : {}),
    target: effectiveTarget,
    botId: bot.id,
    botName: bot.name,
    ...(resolvedLane
      ? { laneId: resolvedLane.id, laneSlug: resolvedLane.slug, laneName: resolvedLane.name }
      : {}),
    ...(resolvedItem
      ? {
          itemUid: resolvedItem.uid,
          itemNumber: resolvedItem.number,
          itemTitle: resolvedItem.title
        }
      : {}),
    action: parsed.action,
    title: parsed.title,
    status: 'queued',
    createdAt: Date.now(),
    explicitReplies: []
  }
  ctx.store.remember(ticket)
  ctx.store.setActiveForThread(threadId, ticketId)

  const existing =
    parsed.threadId || seamTarget.kind === 'bot-lane' ? seam.linkedChat(key, bot.id) : null
  const delivery = existing
    ? await seam.send(host, key, deliveryId, { text: finalPrompt, asker })
    : (
        await seam.start(host, key, deliveryId, {
          agent: bot.agent,
          target: seamTarget,
          prompt: finalPrompt,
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
      connector,
      ...machineField,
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
