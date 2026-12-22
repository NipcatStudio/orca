import type { JournalConnectorReplyRouteKind } from '../agent-session/journal/journal-connector-reply'
import type {
  ConnectorActionResponse,
  ConnectorActionVerb,
  ConnectorActionArgs
} from '../connector-action-contract'
import type { ConnectorTurnFor } from './connector-cloud-contract'
import type { SlackCard } from '../connector-slack-card'

/**
 * Channels hosted on this machine instead of Orca Cloud: the ones Orca ships, and the ones a
 * trusted-worker plugin contributes through `contributes.localChannels`. A source is data, never a
 * closed union: registering a provider is what makes a channel local, so a new channel needs no
 * Orca release. The pattern bounds what a persisted source may ever be.
 */
export const LOCAL_CHANNEL_SOURCE_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/

export type LocalChannelSource = string

/** Syntactically a local channel source. Whether one is registered is the registry's answer. */
export function isLocalChannelSource(source: string): source is LocalChannelSource {
  return LOCAL_CHANNEL_SOURCE_PATTERN.test(source)
}

/** What a channel's provider can do; the host reads it instead of testing for one channel. */
export type LocalChannelCapabilities = {
  /** Orca's durable `journal_connector_replies` queue sends this channel's answers. */
  outbox: boolean
  /** `--leave-thread` can mute a thread here. */
  leaveThread: boolean
  /** The asker's images can be downloaded through `downloadAskerImage`. */
  askerImages: boolean
  /** The channel syncs Bot Items topics through the host's `channel.botItems.*` API. */
  itemTopics: boolean
  /** Native card formats `connector.act` may carry (`nativeCard.format`). */
  nativeCardFormats?: readonly string[]
  /** Read-only CLI verbs, so the bot preamble may tell an agent about them. */
  readOnlyVerbs?: readonly string[]
}

/** How a channel presents itself: what the connector list, the CLI and a bot's preamble read. */
export type LocalChannelDescriptor = {
  source: LocalChannelSource
  displayName: string
  /** The hosts this channel's links may open in the asker's tag. */
  linkHosts?: readonly string[]
  /** A line a bot's preamble adds about this channel's read-only tools. */
  preambleToolLine?: string
  /** A line a bot's preamble adds about this channel's writing rules. */
  preambleRuleLine?: string
  /** The plugin panel that renders this channel's settings, when a plugin contributes it. */
  settingsPanelId?: string
  /** The install identity (`<publisher>.<id>`) that contributes the channel; absent when built in. */
  pluginKey?: string
  capabilities: LocalChannelCapabilities
}

/** A status the connector list and the bot's connector rows can draw for any channel. */
export type LocalChannelStatusSummary = {
  configured: boolean
  enabled: boolean
  connected: boolean
  /** Free-form, channel-defined: `ready`, `connecting`, `degraded`, `disconnected`, ... */
  state: string
  badgeText?: string
  subtitle?: string
  /** Somebody on this machine has to finish setting the channel up. */
  needsOwner?: boolean
  lastError?: string
}

export type LocalChannelConversationKey = {
  source: LocalChannelSource
  externalId: string
}

export type LocalChannelConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'ready'
  | 'connected'
  | 'degraded'

export type LocalChannelStatus = {
  source: LocalChannelSource
  appId: string
  /** A channel-owned state word (`ready`, `degraded`, ...), so a plugin needs no core enum. */
  state: string
  connected: boolean
  wsConnected: boolean
  botOpenId?: string
  botName?: string
  whitelistedChats: number
  hasSecret: boolean
  encryptedStorage: boolean
  readOnlyMode: boolean
  allowProactiveWrites: boolean
  lastEventAt?: number
  lastError?: string
}

export type LocalChannelReplyFile = {
  name: string
  bytes: Buffer
  mimeType?: string
}

/** A channel-native card body: `format` names how the provider validates `payload`. */
export type LocalChannelNativeCard = {
  format: string
  payload: Record<string, unknown>
}

export type LocalChannelSendReplyInput = {
  account?: string
  conversation: LocalChannelConversationKey
  replyId: string
  turnId: number
  text: string
  turnFor?: ConnectorTurnFor
  answerDeliveryId?: string
  routeKind?: JournalConnectorReplyRouteKind
  mentionIds?: readonly string[]
  files?: readonly LocalChannelReplyFile[]
  choices?: readonly string[]
  card?: SlackCard | Record<string, unknown>
  /** A card in the channel's own format, validated by the provider (capabilities.nativeCardFormats). */
  nativeCard?: LocalChannelNativeCard
  proactive?: boolean
}

export type LocalChannelSendReplyResult =
  | {
      ok: true
      status: 'posted' | 'queued' | 'gone'
      messageId?: string
      notices?: string[]
    }
  | {
      ok: false
      error: string
      status: number | null
      permanent?: boolean
    }

export type LocalChannelReactInput = {
  botId: string
  ref: string
  emoji: string
  remove?: boolean
}

export type LocalChannelActInput = {
  botId: string
  verb: ConnectorActionVerb
  ref?: string
  args: ConnectorActionArgs
  conversation?: LocalChannelConversationKey | null
  turnId?: number | null
  answerDeliveryId?: string
  routeKind?: JournalConnectorReplyRouteKind
  turnFor?: ConnectorTurnFor
  signal?: AbortSignal
}

export type LocalChannelDownloadResult = {
  bytes: Buffer
  name?: string
  mimeType?: string
}

export type LocalChannelSettingsActionInput = {
  botId: string
  action: string
  params: Record<string, unknown>
}

/**
 * A host-side adapter for a locally connected channel. Registered on `LocalChannelRegistry`,
 * dispatched ahead of `ConnectorCloud`, and asked for capabilities rather than tested for by name.
 * Every member past `react` is optional: a channel that cannot do one simply says so by omission.
 */
export type LocalChannelProvider = {
  readonly source: LocalChannelSource
  /** Present for a channel whose settings UI can describe itself; the built-in one may omit it. */
  readonly descriptor?: LocalChannelDescriptor
  status(botId?: string): Promise<LocalChannelStatus | null>
  /** A channel-agnostic status, for lists that must not know one channel's shape. */
  statusSummary?(botId: string): Promise<LocalChannelStatusSummary | null>
  sendReply(input: LocalChannelSendReplyInput): Promise<LocalChannelSendReplyResult>
  act(input: LocalChannelActInput): Promise<ConnectorActionResponse>
  react(input: LocalChannelReactInput): Promise<{ ok: true } | { ok: false; error: string }>
  downloadAskerImage?(
    input: {
      botId: string
      ref: string
      fileId: string
      conversation: LocalChannelConversationKey
    },
    signal: AbortSignal
  ): Promise<LocalChannelDownloadResult | null>
  /** The thread a message ref names, as the conversation id it wakes. */
  threadKeyOfRef?(messageRef: string | undefined): string | null | Promise<string | null>
  /** The message ref a bot writes to wake a conversation it can only place. */
  wakingMessageRef?(
    conversation: LocalChannelConversationKey
  ): string | null | Promise<string | null>
  canLeaveThread?(key: LocalChannelConversationKey): boolean | Promise<boolean>
  onThreadMuteChanged?(key: LocalChannelConversationKey, muted: boolean): void
  /** The accounts (`<source>:<accountId>`) whose owed replies this provider delivers itself. */
  outboxAccounts?(): readonly string[]
  /** A settings action from the Bot's connector row (`bots.channels.invoke`). */
  invokeSettingsAction?(input: LocalChannelSettingsActionInput): Promise<unknown>
  onBotsChanged?(): Promise<void> | void
  onItemsChanged?(items: readonly { uid: string; ownerBotId?: string }[]): void
  drainReplies?(): Promise<void> | void
  stop?(): Promise<void> | void
}

/** Kept for the built-in adapters that only implement the original member set. */
export type LocalChannelAdapter = LocalChannelProvider

/** What `bots.channels.catalog` answers: a channel the connector list may show. */
export type LocalChannelCatalogEntry = {
  source: LocalChannelSource
  displayName: string
  capabilities: LocalChannelCapabilities
  pluginKey?: string
  settingsPanelId?: string
}
