import type { Bot } from '../../shared/bot-types'
import type {
  ConversationEvent,
  ConversationSnapshot
} from '../external-conversations/external-conversation-events'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import { type BridgeTicketStore, isTerminalTicketStatus } from './local-bridge-tickets'

export type ResolveBridgeBotInput = {
  botsEnabled: () => boolean
  listBots: () => readonly Bot[]
  defaultBotSelector?: string
  selector?: string
}

export function resolveBridgeBot(input: ResolveBridgeBotInput): { bot?: Bot; error?: string } {
  if (!input.botsEnabled()) {
    return { error: 'bots_disabled' }
  }
  const bots = input.listBots()
  if (bots.length === 0) {
    return { error: 'no_bots_configured' }
  }
  const wanted =
    input.selector?.trim() ||
    input.defaultBotSelector?.trim() ||
    process.env.ORCA_BRIDGE_DEFAULT_BOT?.trim()
  if (wanted) {
    const lowered = wanted.toLowerCase()
    const exact =
      bots.find((entry) => entry.id === wanted) ??
      bots.find((entry) => entry.name.toLowerCase() === lowered)
    if (exact) {
      return exact.paused ? { error: `bot_paused:${exact.name}` } : { bot: exact }
    }
    if (input.selector?.trim()) {
      return { error: `bot_not_found:${input.selector.trim()}` }
    }
  }
  const preferred =
    bots.find((entry) => !entry.paused && entry.name === '哈基米') ??
    bots.find((entry) => !entry.paused)
  return preferred ? { bot: preferred } : { error: 'all_bots_paused' }
}

export function applyBridgeSeamEvent(
  store: BridgeTicketStore,
  seam: ExternalConversationSeam,
  event: ConversationSnapshot | ConversationEvent
): void {
  if (event.kind === 'snapshot') {
    for (const entry of event.conversations) {
      if (entry.conversation.source !== 'bridge') {
        continue
      }
      const ticket = store.findActiveForThread(entry.conversation.externalId)
      if (!ticket) {
        continue
      }
      ticket.paneKey = entry.paneKey
      ticket.turnId = entry.turnId
      ticket.workersRunning = entry.workersRunning
      if (entry.prompt) {
        ticket.prompt = entry.prompt
        ticket.status = 'waiting_approval'
      } else if (entry.working && ticket.status === 'queued') {
        ticket.status = 'running'
        ticket.startedAt ??= Date.now()
      }
    }
    return
  }

  if (event.conversation.source !== 'bridge') {
    return
  }
  const threadId = event.conversation.externalId
  const ticket = store.findActiveForThread(threadId)
  if (!ticket) {
    return
  }

  if (event.kind === 'linked') {
    ticket.paneKey = event.paneKey
    ticket.sessionId = seam.linkedChat(event.conversation, ticket.botId)?.sessionId
    store.saveAndNotify(ticket)
    return
  }
  if (event.kind === 'turn-started') {
    const target =
      event.deliveryId && event.deliveryId !== ticket.deliveryId
        ? (store.findByDeliveryId(event.deliveryId) ?? ticket)
        : ticket
    if (isTerminalTicketStatus(target.status)) {
      return
    }
    store.setActiveForThread(threadId, target.ticketId)
    target.status = 'running'
    target.startedAt ??= event.at
    target.turnId = event.at
    target.paneKey = event.paneKey
    target.prompt = null
    target.sessionId ??= seam.linkedChat(event.conversation, target.botId)?.sessionId
    store.saveAndNotify(target)
    return
  }
  if (event.kind === 'activity') {
    if ('activity' in event && event.activity && typeof event.activity === 'object') {
      ticket.activity = JSON.stringify(event.activity)
    }
    return
  }
  if (event.kind === 'workers') {
    ticket.workersRunning = event.running
    store.saveAndNotify(ticket)
    return
  }
  if (event.kind === 'prompt') {
    ticket.prompt = event.answered ? null : event.prompt
    if (!isTerminalTicketStatus(ticket.status)) {
      ticket.status = event.answered ? 'running' : 'waiting_approval'
    }
    store.saveAndNotify(ticket)
    return
  }
  if (event.kind === 'turn-ended') {
    if (event.origin === 'local' && !event.mirror) {
      return
    }
    ticket.turnId = event.turnId
    ticket.completedAt = event.at
    ticket.stopReason = event.stopReason
    ticket.prompt = null
    ticket.workersRunning = false
    if (event.lastAssistantMessage) {
      ticket.lastAssistantMessage = event.lastAssistantMessage
    }
    if (event.failure) {
      ticket.failure = event.failure
    }
    if (event.links && event.links.length > 0) {
      ticket.links = event.links
    }
    // Why: the seam now names a turn's end with AgentTurnOutcome (cancellation/interruption), so
    // an unconfirmed end is not a success and a cancelled one is not a failure.
    const failed = event.stopReason === 'failure' || Boolean(event.failure)
    const cancelled = event.stopReason === 'cancellation' || event.stopReason === 'interruption'
    ticket.status = cancelled ? 'cancelled' : failed ? 'failed' : 'done'
    if (failed && !ticket.error) {
      // Why: a failure carries a category, not a sentence; the category is the one stable text.
      ticket.error =
        event.failure?.category ?? (event.stopReason ? `turn_${event.stopReason}` : 'turn_failed')
    }
    store.clearActiveForThread(threadId, ticket.ticketId)
    store.saveAndNotify(ticket)
    return
  }
  if (event.kind === 'unlinked' && !isTerminalTicketStatus(ticket.status)) {
    ticket.status = 'cancelled'
    ticket.completedAt = Date.now()
    ticket.error = 'chat_closed'
    store.clearActiveForThread(threadId, ticket.ticketId)
    store.saveAndNotify(ticket)
  }
}
