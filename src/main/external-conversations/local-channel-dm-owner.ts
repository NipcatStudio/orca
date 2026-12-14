import type { JournalConnectorReplyRow } from '../../shared/agent-session/journal/journal-connector-reply'
import type { Bot } from '../../shared/bot-types'
import type { BotLane } from '../../shared/bots/bot-lanes'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { findLink, type ExternalConversationLinkStore } from './external-conversation-links'
import type { ConversationKey } from './external-conversation-types'

export type ChannelOwnerStore = ExternalConversationLinkStore & {
  getBots?: () => readonly Pick<Bot, 'id' | 'localChannels' | 'chatSessionId'>[]
  getBotLanes?: () => {
    lanes: readonly Pick<BotLane, 'id' | 'botId' | 'state' | 'currentChatId'>[]
  }
}

export function isDirectLink(link: ExternalConversationLink): boolean {
  return Boolean(link.localDm || link.opener?.dm || link.bot?.kind === 'bot-chat')
}

export function configuredDmOwner(
  store: ChannelOwnerStore,
  link: ExternalConversationLink
): string | undefined {
  const target = link.bot
  if (!target) {
    return undefined
  }
  const bot = store.getBots?.().find(({ id }) => id === target.botId)
  const laneId = bot?.localChannels?.[link.source]?.defaultInboundLaneId
  if (typeof laneId === 'string' && laneId) {
    return (
      store
        .getBotLanes?.()
        .lanes.find(
          (lane) => lane.botId === target.botId && lane.id === laneId && lane.state === 'active'
        )?.currentChatId ?? undefined
    )
  }
  return target.kind === 'bot-chat' ? (bot?.chatSessionId ?? undefined) : undefined
}

/** Undefined means an unclassified legacy conversation; null means a DM lost its link. */
export function dmOwnerSessionId(
  store: ChannelOwnerStore,
  key: ConversationKey,
  defaultDm: boolean
): string | null | undefined {
  const link = findLink(store, key)?.link
  if (!defaultDm && (!link || !isDirectLink(link))) {
    return undefined
  }
  if (!link) {
    return null
  }
  return configuredDmOwner(store, link) ?? link.sessionId
}

export function enforceLegacyDm(): boolean {
  return process.env.ORCA_DM_EGRESS_LEGACY_MODE?.trim().toLowerCase() === 'enforce'
}

export async function outboxDmOwner(
  store: ChannelOwnerStore,
  { conversation, routeKind }: JournalConnectorReplyRow,
  legacyDirect: () => Promise<boolean>
): Promise<string | null | undefined> {
  const owner = dmOwnerSessionId(store, conversation, routeKind === 'default_dm')
  if (owner !== undefined || routeKind !== undefined) {
    return owner
  }
  // Links from before DM metadata may still have the asker's place in the journal.
  try {
    return (await legacyDirect()) ? dmOwnerSessionId(store, conversation, true) : undefined
  } catch (error) {
    if (enforceLegacyDm()) {
      throw error
    }
    console.warn(`[${conversation.source}][egress-guard] could not classify legacy reply`, error)
    return undefined
  }
}
