import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import type { LocalChannelProvider } from '../../shared/connectors/local-channel-contract'
import { allLinks, findLink, sameConversation } from './external-conversation-links'
import type { ReplyTarget } from './external-conversation-types'
import {
  dmOwnerSessionId,
  enforceLegacyDm,
  isDirectLink,
  type ChannelOwnerStore
} from './local-channel-dm-owner'

export function localReplyAllowed(
  store: ChannelOwnerStore,
  sessionId: string | null,
  target: ReplyTarget
): boolean {
  const { key, routeKind, answerDeliveryId, bot } = target
  if (target.turnId === null || (bot?.kind === 'bot-lane' && !answerDeliveryId)) {
    return false
  }
  if (routeKind === 'thread' || routeKind === 'explicit_target') {
    return Boolean(answerDeliveryId)
  }
  const owner = dmOwnerSessionId(store, key, routeKind === 'default_dm')
  if (owner === undefined) {
    return true
  }
  if (!answerDeliveryId || !sessionId) {
    return false
  }
  if (sessionId !== owner && !routeKind && !enforceLegacyDm()) {
    console.warn(`[${key.source}][egress-guard] allowing non-owner legacy reply`, {
      sessionId,
      owner,
      answerDeliveryId
    })
    return true
  }
  return sessionId === owner
}

function directAliasMatcher(ref: string) {
  const raw = ref.toLowerCase()
  const mention = raw.startsWith('@') ? raw.slice(1).trim() : undefined
  const tokens = new Set<string>()
  for (const part of [...ref.split(':'), ...(URL.parse(ref)?.searchParams.values() ?? [])]) {
    tokens.add(part.toLowerCase())
    try {
      for (const decoded of decodeURIComponent(part).split(':')) {
        tokens.add(decoded.trim().toLowerCase())
      }
    } catch {
      // An opaque provider ref may contain literal percent signs.
    }
  }
  const matches = (value?: string) => {
    const id = value?.trim().toLowerCase()
    return id && (raw === id || mention === id || (id.length >= 3 && tokens.has(id)))
  }
  return (link: ExternalConversationLink) => {
    const name =
      link.localDm?.ownerName ?? (link.opener?.role === 'owner' ? link.opener.name : undefined)
    return (
      isDirectLink(link) &&
      (matches(link.localDm?.placeId) ||
        matches(link.localDm?.ownerId) ||
        (mention && mention === name?.trim().toLowerCase()))
    )
  }
}

export async function localPostAllowed(
  store: ChannelOwnerStore,
  provider: Pick<LocalChannelProvider, 'source' | 'threadKeyOfRef'>,
  input: {
    botId: string
    sessionId: string
    ref?: string
    verb?: 'post' | 'reply'
    automationRun?: boolean
    collaborationMail?: boolean
    target?: ReplyTarget | null
  }
): Promise<boolean> {
  if (input.automationRun) {
    return true
  }
  const { source } = provider
  const ref = input.ref?.trim()
  const target = input.target?.key.source === source ? input.target : null
  const externalId = ref ? ((await provider.threadKeyOfRef?.(ref)) ?? ref) : target?.key.externalId
  if (!externalId) {
    return true
  }
  let link = findLink(store, { source, externalId })?.link
  if (!link && ref) {
    const matches = directAliasMatcher(ref)
    for (const entry of allLinks(store)) {
      const candidate = entry.link
      if (
        candidate.source === source &&
        candidate.bot?.botId === input.botId &&
        matches(candidate)
      ) {
        link = candidate
        break
      }
    }
  }
  // Old shared Lane bindings may predate the direct-message place stamp.
  const unclassifiedMail =
    input.collaborationMail &&
    link?.bot?.kind === 'bot-lane' &&
    !link.opener &&
    target?.routeKind !== 'thread'
  if (!link || (!isDirectLink(link) && !unclassifiedMail)) {
    if (target?.routeKind === 'default_dm' && target.key.externalId === externalId) {
      return localReplyAllowed(store, input.sessionId, target)
    }
    return true
  }
  if (link.bot?.botId !== input.botId) {
    return false
  }
  if (input.verb !== 'reply' && dmOwnerSessionId(store, link, true) === input.sessionId) {
    return true
  }
  return Boolean(
    target?.answerDeliveryId &&
    (target.routeKind === 'explicit_target' ||
      (input.verb === 'reply' && target.routeKind !== 'thread')) &&
    sameConversation(link, target.key) &&
    localReplyAllowed(store, input.sessionId, target)
  )
}
