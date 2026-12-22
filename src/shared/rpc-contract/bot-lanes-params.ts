import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { OptionalPlainString, OptionalString } from './rpc-param-primitives'

export const BotLanesParams = lazyZodSchema(() =>
  z.object({ botId: OptionalString, callerSessionId: OptionalString })
)
export const BotLaneParams = lazyZodSchema(() =>
  BotLanesParams.extend({
    slug: z.string().min(1).max(100),
    name: z.string().trim().min(1).max(200).optional(),
    purpose: z.string().trim().min(1).max(1000).optional(),
    charter: z.string().max(100_000).optional(),
    defaults: z
      .object({
        agent: OptionalPlainString,
        model: OptionalPlainString,
        effort: OptionalPlainString,
        repoId: OptionalPlainString,
        worktreeSelector: OptionalPlainString
      })
      .optional(),
    externalSyncDefault: z.boolean().optional(),
    fromChat: OptionalString,
    keepChatAgent: z.boolean().optional(),
    migrateOpenItems: z.boolean().optional(),
    resetIfChanged: z.boolean().optional(),
    handover: z.boolean().optional(),
    onlyIfGone: z.boolean().optional()
  })
)
