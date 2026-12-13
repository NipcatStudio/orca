import * as z from 'zod'
import { LOCAL_CHANNEL_SOURCE_PATTERN } from '../../connectors/local-channel-contract'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import { requiredString } from '../rpc-param-primitives'

/** `bots.channels.*`: the Bot connector row for a locally hosted channel, whichever plugin serves it. */

const ChannelSource = lazyZodSchema(() =>
  z
    .string()
    .regex(
      LOCAL_CHANNEL_SOURCE_PATTERN,
      'must be a channel id: a lower-case letter, then letters, digits, `_` or `-`'
    )
)

export const BotChannelsCatalogParams = lazyZodSchema(() =>
  z.object({ callerSessionId: z.string().min(1).max(128).optional() })
)
export type BotChannelsCatalogParams = z.infer<typeof BotChannelsCatalogParams>

export const BotChannelsStatusParams = lazyZodSchema(() =>
  z.object({
    botId: requiredString('Missing bot id'),
    source: ChannelSource
  })
)
export type BotChannelsStatusParams = z.infer<typeof BotChannelsStatusParams>

export const BotChannelsInvokeParams = lazyZodSchema(() =>
  z.object({
    botId: requiredString('Missing bot id'),
    source: ChannelSource,
    /** The channel's own action, such as `connect`, `test` or `syncMembers`. */
    action: z.string().min(1).max(64),
    /** The action's own arguments; a secret one is redacted before it reaches any log. */
    params: z.record(z.string(), z.unknown()).default({})
  })
)
export type BotChannelsInvokeParams = z.infer<typeof BotChannelsInvokeParams>
