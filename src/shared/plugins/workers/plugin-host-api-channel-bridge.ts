import { z } from 'zod'
import { LOCAL_CHANNEL_SOURCE_PATTERN } from '../../connectors/local-channel-contract'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { spec, WORKER_ONLY } from './plugin-host-method-spec'
import { PLUGIN_CHANNEL_ITEM_API } from './plugin-host-api-channel-items'

export type {
  PluginChannelAttachmentInput,
  PluginChannelBotItemEventRow,
  PluginChannelBotItemRow
} from './plugin-host-api-channel-items'

/**
 * Host API 1.12 `channel.*` for the rest of a conversation: answering a prompt, watching the seam,
 * settling a "left this thread" line, and the Bot Items a topics bridge reads and writes. Together
 * with `channel.seam.start`/`send` these are the whole surface an Item-topic bridge needs, so a
 * channel's Bot Items syncing lives in its worker instead of in core.
 */

export const PLUGIN_CHANNEL_BRIDGE_SINCE = 12

const channelSource = lazyZodSchema(() => z.string().regex(LOCAL_CHANNEL_SOURCE_PATTERN))
const conversationKey = {
  source: channelSource,
  externalId: lazyZodSchema(() => z.string().min(1).max(512))
}
const channelOk = lazyZodSchema(() => z.object({ ok: z.literal(true) }))
const deliveryOutcome = lazyZodSchema(() =>
  z.object({
    outcome: z.enum(['started', 'queued', 'refused']),
    reason: z.string().max(64).optional(),
    sessionId: z.string().max(128).optional()
  })
)

const seamAnswerPromptParams = lazyZodSchema(() =>
  z
    .strictObject({
      ...conversationKey,
      promptId: z.string().min(1).max(128),
      /** The chosen option, or free text, never both. */
      optionId: z.string().min(1).max(256).optional(),
      text: z.string().min(1).max(4000).optional()
    })
    .refine((params) => (params.optionId === undefined) !== (params.text === undefined), {
      message: 'answer with exactly one of optionId or text'
    })
)

const seamSourceParams = lazyZodSchema(() => z.strictObject({ source: channelSource }))
const seamWatchParams = lazyZodSchema(() =>
  z.strictObject({
    source: channelSource,
    /** `status`: phase and tool summary; `thinking`: also a redacted reasoning tail. Absent is off. */
    progress: z.enum(['status', 'thinking']).optional()
  })
)

const seamLeaveLinesParams = lazyZodSchema(() =>
  z.strictObject({
    ...conversationKey,
    /** `reply`: this channel posted the turn's answer. `turn-ended`: it saw the turn end. */
    kind: z.enum(['reply', 'turn-ended']),
    turnId: z.number().int().min(0).optional()
  })
)

const seamReadLinkResult = lazyZodSchema(() =>
  z.object({
    linked: z.boolean(),
    botId: z.string().max(128).optional(),
    sessionId: z.string().max(128).optional(),
    muted: z.boolean()
  })
)

export const PLUGIN_CHANNEL_BRIDGE_API = {
  'channel.seam.answerPrompt': spec({
    summary:
      'Answers a prompt this channel’s thread raised, as clicking its decision card would: the picked option, or the text typed for it.',
    since: PLUGIN_CHANNEL_BRIDGE_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: true,
    surfaces: WORKER_ONLY,
    params: seamAnswerPromptParams,
    result: deliveryOutcome
  }),
  'channel.seam.watch': spec({
    summary:
      'Starts receiving this channel’s conversations as `channel.seamEvent` calls: prompts it may card, turn progress when `progress` asks for it, and turns that ended. Ignore any event `kind` this plugin does not know.',
    since: PLUGIN_CHANNEL_BRIDGE_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: seamWatchParams,
    paramsSince: { progress: 13 },
    result: channelOk
  }),
  'channel.seam.unwatch': spec({
    summary: 'Stops the `channel.seamEvent` stream for a channel.',
    since: PLUGIN_CHANNEL_BRIDGE_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: seamSourceParams,
    result: channelOk
  }),
  'channel.seam.leaveLines': spec({
    summary:
      'Tells Orca a turn’s reply or end reached the thread, so the "I’ve left this thread" line it owes posts now instead of on a reconnect.',
    since: PLUGIN_CHANNEL_BRIDGE_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: seamLeaveLinesParams,
    result: channelOk
  }),
  'channel.seam.readLink': spec({
    summary: 'The Bot chat a conversation on this channel is linked to on this host, and its mute.',
    since: PLUGIN_CHANNEL_BRIDGE_SINCE,
    scope: 'bot-channel',
    capability: 'bots:channel',
    mutation: false,
    surfaces: WORKER_ONLY,
    params: lazyZodSchema(() => z.strictObject(conversationKey)),
    result: seamReadLinkResult
  }),
  ...PLUGIN_CHANNEL_ITEM_API
} as const

export type PluginChannelBridgeApi = typeof PLUGIN_CHANNEL_BRIDGE_API
