import { z } from 'zod'
import { LOCAL_CHANNEL_SOURCE_PATTERN } from '../../connectors/local-channel-contract'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { safePluginDisplayText } from '../manifest/plugin-display-text'
import { pluginIdSchema } from '../manifest/plugin-manifest-fields'
import { pluginFieldDoc, PLUGIN_LOCAL_CHANNELS_SINCE } from '../manifest/plugin-schema-field-docs'

export const PLUGIN_LOCAL_CHANNEL_LIMIT = 4
/** Bound on a preamble line: it is spliced into a bot's instructions, so it stays short. */
export const PLUGIN_LOCAL_CHANNEL_LINE_MAX = 400
const NATIVE_CARD_FORMAT = /^[a-z][a-z0-9.-]{1,47}$/
const READ_ONLY_VERB = /^[a-z][a-z0-9-]{0,31}$/
const LINK_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/

/** What a channel contributes can do; the host reads this instead of testing for one channel. */
export const pluginLocalChannelCapabilitiesSchema = lazyZodSchema(() =>
  z
    .strictObject({
      /** Answers ride Orca's durable reply outbox (`journal_connector_replies`). */
      outbox: z.boolean().default(false),
      /** `--leave-thread` can mute one of its threads. */
      leaveThread: z.boolean().default(false),
      /** The asker's images download through the host. */
      askerImages: z.boolean().default(false),
      /** Bot Items topics sync through `channel.botItems.*`. */
      itemTopics: z.boolean().default(false),
      /** Card formats `connector.act` may carry as `nativeCard.format`. */
      nativeCardFormats: z
        .array(z.string().regex(NATIVE_CARD_FORMAT, 'must be a lower-case format id'))
        .max(8)
        .optional(),
      /** Read-only verbs a bot's preamble may tell an agent about. */
      readOnlyVerbs: z
        .array(z.string().regex(READ_ONLY_VERB, 'must be a lower-case verb'))
        .max(24)
        .optional()
    })
    .meta({
      id: 'LocalChannelCapabilities',
      description: 'What a contributed local channel can do.'
    })
)

/** One channel a trusted-worker plugin hosts on this machine. */
export const pluginLocalChannelContributionSchema = lazyZodSchema(() =>
  z
    .strictObject({
      source: z
        .string()
        .regex(
          LOCAL_CHANNEL_SOURCE_PATTERN,
          'must be a lower-case channel id: a letter, then letters, digits, `_` or `-`'
        )
        .meta(
          pluginFieldDoc(
            'The channel id its refs and conversations use (`testchan`). Unique among the channels installed on a computer; only the first approved provider is mounted.',
            PLUGIN_LOCAL_CHANNELS_SINCE,
            ['testchan']
          )
        ),
      displayName: safePluginDisplayText(z.string().min(1).max(64)).meta(
        pluginFieldDoc('Name the Bot connector list shows.', PLUGIN_LOCAL_CHANNELS_SINCE, [
          'Testchan'
        ])
      ),
      linkHosts: z
        .array(z.string().regex(LINK_HOST, 'must be a bare lower-case host'))
        .max(8)
        .optional()
        .meta(
          pluginFieldDoc(
            'Hosts this channel’s links may open in the tag a message carries, such as `applink.example.com`. Anything else is dropped, never opened.',
            PLUGIN_LOCAL_CHANNELS_SINCE,
            [['applink.example.com']]
          )
        ),
      settingsPanelId: pluginIdSchema
        .optional()
        .meta(
          pluginFieldDoc(
            'The `contributes.panels` id that renders this channel’s settings inside the Bot’s connector row. Without one the row shows only status.',
            PLUGIN_LOCAL_CHANNELS_SINCE,
            ['testchan-settings']
          )
        ),
      preambleToolLine: safePluginDisplayText(z.string().min(1).max(PLUGIN_LOCAL_CHANNEL_LINE_MAX))
        .optional()
        .meta(
          pluginFieldDoc(
            'One short line a bot’s instructions add about this channel’s read-only tools.',
            PLUGIN_LOCAL_CHANNELS_SINCE
          )
        ),
      preambleRuleLine: safePluginDisplayText(z.string().min(1).max(PLUGIN_LOCAL_CHANNEL_LINE_MAX))
        .optional()
        .meta(
          pluginFieldDoc(
            'One short line a bot’s instructions add about this channel’s writing rules.',
            PLUGIN_LOCAL_CHANNELS_SINCE
          )
        ),
      capabilities: pluginLocalChannelCapabilitiesSchema.meta(
        pluginFieldDoc(
          'What the channel can do. Each capability off means the host never asks for it.',
          PLUGIN_LOCAL_CHANNELS_SINCE
        )
      )
    })
    .meta({
      id: 'LocalChannelContribution',
      description:
        'A channel hosted on this machine through the plugin’s worker. Requires `trusted-worker` and the `bots:channel` capability.'
    })
)

export type PluginLocalChannelContribution = z.infer<typeof pluginLocalChannelContributionSchema>
export type PluginLocalChannelCapabilities = z.infer<typeof pluginLocalChannelCapabilitiesSchema>
