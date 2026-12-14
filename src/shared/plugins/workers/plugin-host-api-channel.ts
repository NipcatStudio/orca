import { JOURNAL_CONNECTOR_REPLY_ROUTE_KINDS } from '../../agent-session/journal/journal-connector-reply'
import { BOT_AGENTS } from '../../bots/bot-agents'
import { BOT_EFFORT_VALUES } from '../../bots/bot-effort-values'
import { localChannelConfig as channelBotConfig } from '../../connectors/local-channel-config'
import { z } from 'zod'
import { ConnectorAsker } from '../../connector-asker-contract'
import { LOCAL_CHANNEL_SOURCE_PATTERN } from '../../connectors/local-channel-contract'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { spec, WORKER_ONLY } from './plugin-host-method-spec'
import { PLUGIN_CHANNEL_BRIDGE_API } from './plugin-host-api-channel-bridge'

/**
 * Host API 1.11 `channel.*`: what a trusted-worker plugin calls to serve a Bot's locally hosted
 * channel — the same seam the channels Orca ships use, reached from a worker. Nothing here names a
 * channel: each call carries the `source` the plugin contributed.
 *
 * The other direction (the host asking the worker for status, replies and actions) is
 * `PLUGIN_CHANNEL_WORKER_METHODS` in plugin-channel-worker-protocol.ts. Prompt answers, the seam
 * watch, Bot Items and attachments arrived in 1.12, in plugin-host-api-channel-bridge.ts.
 */

export const PLUGIN_CHANNEL_SINCE = 11
export const PLUGIN_CHANNEL_ACCOUNT_LIMIT = 16
const PLUGIN_CHANNEL_ACCOUNTS = lazyZodSchema(() =>
  z
    .array(
      z
        .string()
        .min(3)
        .max(160)
        .regex(/^[a-z][a-z0-9_-]{1,31}:[^\s:]{1,128}$/, 'must be <source>:<accountId>')
    )
    .max(PLUGIN_CHANNEL_ACCOUNT_LIMIT)
)

const channelSource = lazyZodSchema(() => z.string().regex(LOCAL_CHANNEL_SOURCE_PATTERN))

const channelStatusSummary = lazyZodSchema(() =>
  z.strictObject({
    configured: z.boolean(),
    enabled: z.boolean(),
    connected: z.boolean(),
    state: z.string().min(1).max(32),
    badgeText: z.string().min(1).max(64).optional(),
    subtitle: z.string().min(1).max(200).optional(),
    needsOwner: z.boolean().optional(),
    lastError: z.string().min(1).max(2000).optional()
  })
)

const channelRegisterParams = lazyZodSchema(() =>
  z.strictObject({
    source: channelSource,
    /** The `<source>:<accountId>` accounts whose owed replies this channel delivers. */
    accounts: PLUGIN_CHANNEL_ACCOUNTS.optional(),
    status: channelStatusSummary.optional()
  })
)
const channelRegisterResult = lazyZodSchema(() =>
  z.object({
    /** The Bots on this host whose configuration names this channel. */
    botIds: z.array(z.string().min(1).max(128)).max(256),
    displayName: z.string().min(1).max(64)
  })
)

const channelStatusChangedParams = lazyZodSchema(() =>
  z.strictObject({ source: channelSource, status: channelStatusSummary })
)
const channelOkResult = lazyZodSchema(() => z.object({ ok: z.literal(true) }))

const channelExternalId = lazyZodSchema(() => z.string().min(1).max(512))

const conversationKey = {
  source: channelSource,
  externalId: channelExternalId
}

const CHANNEL_MODEL_OVERRIDE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]*$/
const blankOverride = (value: unknown): unknown =>
  typeof value === 'string' ? value.trim() || undefined : value

const channelSeamStartParams = lazyZodSchema(() =>
  z.strictObject({
    ...conversationKey,
    /** Idempotency key for the delivery: a retried start never runs twice. */
    deliveryId: z.string().min(1).max(256),
    account: z.string().min(3).max(160).optional(),
    routeKind: z.enum(JOURNAL_CONNECTOR_REPLY_ROUTE_KINDS).optional(),
    botId: z.string().min(1).max(128),
    laneId: z.string().min(1).max(128).optional(),
    agent: z.string().min(1).max(64),
    /** New topic chats only: default agent/model/effort choices; absent or blank inherit Bot/Lane defaults. */
    agentOverride: z.preprocess(blankOverride, z.enum(BOT_AGENTS).optional()),
    model: z.preprocess(
      blankOverride,
      z.string().min(1).max(128).regex(CHANNEL_MODEL_OVERRIDE_PATTERN).optional()
    ),
    effort: z.preprocess(blankOverride, z.enum(BOT_EFFORT_VALUES).optional()),
    prompt: z.string().min(1).max(200_000),
    asker: ConnectorAsker.optional(),
    note: z.string().min(1).max(4000).optional()
  })
)
const deliveryOutcome = lazyZodSchema(() =>
  z.object({
    outcome: z.enum(['started', 'queued', 'refused']),
    reason: z.string().max(64).optional(),
    sessionId: z.string().max(128).optional()
  })
)

const channelSeamSendParams = lazyZodSchema(() =>
  z.strictObject({
    ...conversationKey,
    deliveryId: z.string().min(1).max(256),
    account: z.string().min(3).max(160).optional(),
    routeKind: z.enum(JOURNAL_CONNECTOR_REPLY_ROUTE_KINDS).optional(),
    text: z.string().min(1).max(200_000),
    asker: ConnectorAsker.optional(),
    note: z.string().min(1).max(4000).optional()
  })
)

const channelSeamReadMuteParams = lazyZodSchema(() => z.strictObject(conversationKey))
const channelSeamReadMuteResult = lazyZodSchema(() =>
  z.object({ muted: z.boolean(), botId: z.string().max(128).optional() })
)

const channelBotsListParams = lazyZodSchema(() => z.strictObject({ source: channelSource }))

const channelBotsListResult = lazyZodSchema(() =>
  z.object({
    bots: z
      .array(
        z.object({
          id: z.string().min(1).max(128),
          name: z.string().max(256),
          paused: z.boolean(),
          /** The Bot's saved configuration for this plugin's channel; null when it has none. */
          config: channelBotConfig.nullable()
        })
      )
      .max(256)
  })
)

const channelBotUpdateConfigParams = lazyZodSchema(() =>
  z.strictObject({
    botId: z.string().min(1).max(128),
    source: channelSource,
    config: channelBotConfig
  })
)

export const PLUGIN_CHANNEL_HOST_API = {
  'channel.register': spec({
    summary:
      'Announces a channel this plugin contributes, with the accounts whose owed replies it delivers and its current status.',
    since: PLUGIN_CHANNEL_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: channelRegisterParams,
    result: channelRegisterResult
  }),
  'channel.statusChanged': spec({
    summary: 'Tells Orca a channel’s status changed, so Bot rows and lists redraw.',
    since: PLUGIN_CHANNEL_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: channelStatusChangedParams,
    result: channelOkResult
  }),
  'channel.seam.start': spec({
    summary:
      'Starts a Bot conversation for one of this channel’s threads: the bot’s chat, a Lane, or a new one Orca decides; optional agent/model/effort overrides apply only to a new topic chat.',
    since: PLUGIN_CHANNEL_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: channelSeamStartParams,
    paramsSince: { agentOverride: 13, model: 13, effort: 13 },
    result: deliveryOutcome
  }),
  'channel.seam.send': spec({
    summary: 'Sends a later message of this channel’s into a conversation Orca already linked.',
    since: PLUGIN_CHANNEL_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: channelSeamSendParams,
    result: deliveryOutcome
  }),
  'channel.seam.readMute': spec({
    summary: 'Whether a person muted this conversation in Orca.',
    since: PLUGIN_CHANNEL_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: channelSeamReadMuteParams,
    result: channelSeamReadMuteResult
  }),
  'channel.bots.list': spec({
    summary: 'Every Bot on this host, with its saved configuration for this plugin’s channel.',
    since: PLUGIN_CHANNEL_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: channelBotsListParams,
    result: channelBotsListResult
  }),
  'channel.bots.updateConfig': spec({
    summary:
      'Saves one Bot’s configuration for this plugin’s channel under `bot.localChannels.<source>`; secrets are refused.',
    since: PLUGIN_CHANNEL_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: channelBotUpdateConfigParams,
    result: channelOkResult
  }),
  ...PLUGIN_CHANNEL_BRIDGE_API
} as const

export type PluginChannelHostApi = typeof PLUGIN_CHANNEL_HOST_API
