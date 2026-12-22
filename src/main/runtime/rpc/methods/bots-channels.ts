// `bots.channels.*`: the Bot connector row for a locally hosted channel — what channels this host
// has, one Bot's status on one of them, and its settings actions — whichever plugin serves it.
import type { LocalChannelStatusSummary } from '#shared/connectors/local-channel-contract'
import {
  BotChannelsCatalogParams,
  BotChannelsInvokeParams,
  BotChannelsStatusParams
} from '#shared/rpc-contract/bots/bot-channel-params'
import { defineMethod, InvalidArgumentError } from '../core'

export type BotChannelsCatalogResult = {
  channels: {
    source: string
    displayName: string
    capabilities: {
      outbox: boolean
      leaveThread: boolean
      askerImages: boolean
      itemTopics: boolean
      nativeCardFormats?: readonly string[]
      readOnlyVerbs?: readonly string[]
    }
    pluginKey?: string
    settingsPanelId?: string
  }[]
}

export type BotChannelsInvokeResult = { ok: true; result?: unknown }

export const BOT_CHANNEL_METHODS = [
  defineMethod({
    name: 'bots.channels.catalog',
    permission: 'accounts-admin',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: 'refused' },
    params: BotChannelsCatalogParams,
    handler: async (_params, context): Promise<BotChannelsCatalogResult> => {
      const registry = context.runtime.getLocalChannelRegistry?.() ?? null
      return { channels: registry?.catalog() ?? [] }
    }
  }),

  defineMethod({
    name: 'bots.channels.status',
    permission: 'accounts-admin',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: 'refused' },
    params: BotChannelsStatusParams,
    handler: async ({ botId, source }, context): Promise<LocalChannelStatusSummary | null> => {
      const { runtime } = context
      runtime.parts.bots.records.assertEnabled()
      const bot = runtime.parts.bots.records.list().find((candidate) => candidate.id === botId)
      if (!bot) {
        throw new InvalidArgumentError(`no Bot named ${botId}`)
      }
      const registry = runtime.getLocalChannelRegistry?.() ?? null
      if (!registry?.has(source)) {
        throw new InvalidArgumentError(`no ${source} channel is hosted on this machine`)
      }
      return await registry.statusSummary(botId, source)
    }
  }),

  defineMethod({
    name: 'bots.channels.invoke',
    permission: 'accounts-admin',
    share: 'not-shared',
    callers: { phone: 'refused', teammate: 'refused' },
    params: BotChannelsInvokeParams,
    handler: async (
      { botId, source, action, params },
      context
    ): Promise<BotChannelsInvokeResult> => {
      const { runtime } = context
      runtime.parts.bots.records.assertEnabled()
      const bot = runtime.parts.bots.records.list().find((candidate) => candidate.id === botId)
      if (!bot) {
        throw new InvalidArgumentError(`no Bot named ${botId}`)
      }
      const registry = runtime.getLocalChannelRegistry?.() ?? null
      if (!registry?.has(source)) {
        throw new InvalidArgumentError(`no ${source} channel is hosted on this machine`)
      }
      const result = await registry.invokeSettingsAction(source, { botId, action, params })
      return result === undefined ? { ok: true } : { ok: true, result }
    }
  })
]
