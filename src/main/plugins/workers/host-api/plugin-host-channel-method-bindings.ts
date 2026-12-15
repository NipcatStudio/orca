import type { JournalConnectorReplyRouteKind } from '../../../../shared/agent-session/journal/journal-connector-reply'
import { PLUGIN_HOST_API } from '../../../../shared/plugins/workers/plugin-host-api'
import type { PluginHostMethodName } from '../../../../shared/plugins/workers/plugin-host-api'
import type { PLUGIN_CHANNEL_HOST_API } from '../../../../shared/plugins/workers/plugin-host-api-channel'
import type { PLUGIN_CHANNEL_BRIDGE_API } from '../../../../shared/plugins/workers/plugin-host-api-channel-bridge'
import type { ConnectorAsker } from '../../../../shared/connector-asker-contract'
import type { LocalChannelStatusSummary } from '../../../../shared/connectors/local-channel-contract'
import type { PluginChannelBridgeHostServices } from './plugin-host-channel-bridge-method-bindings'
import { PluginHostCallError } from './plugin-host-call-scope'
import { bind, type BoundPluginHostMethod } from './plugin-host-method-bind'

/** What one `channel.seam.start`/`send` ended as, as the runtime told it. */
export type PluginChannelDeliveryOutcome = {
  outcome: 'started' | 'queued' | 'refused'
  reason?: string
  sessionId?: string
}

export type PluginChannelBotSummary = {
  id: string
  name: string
  paused: boolean
  config: Record<string, unknown> | null
}

/**
 * The host's side of `channel.*`: the same seam the built-in channels use, reached from a plugin's
 * worker. Implemented in `plugin-runtime-binding.ts` against the Orca runtime; absent where no
 * runtime (or no Bot channels) exists.
 */
export type PluginChannelConversationHostServices = {
  /** Announced by the worker on activate: the channel exists, and these are its accounts. */
  register(input: {
    pluginKey: string
    source: string
    accounts?: readonly string[]
    status?: LocalChannelStatusSummary
  }): Promise<{ botIds: string[]; displayName: string }>
  statusChanged(input: {
    pluginKey: string
    source: string
    status: LocalChannelStatusSummary
  }): Promise<void>
  start(input: {
    pluginKey: string
    source: string
    externalId: string
    deliveryId: string
    account?: string
    routeKind?: JournalConnectorReplyRouteKind
    botId: string
    laneId?: string
    agent: string
    agentOverride?: string
    model?: string
    effort?: string
    prompt: string
    asker?: ConnectorAsker
    note?: string
  }): Promise<PluginChannelDeliveryOutcome>
  send(input: {
    pluginKey: string
    source: string
    externalId: string
    deliveryId: string
    account?: string
    routeKind?: JournalConnectorReplyRouteKind
    text: string
    asker?: ConnectorAsker
    note?: string
  }): Promise<PluginChannelDeliveryOutcome>
  readMute(input: {
    pluginKey: string
    source: string
    externalId: string
  }): Promise<{ muted: boolean; botId?: string }>
  listBots(input: {
    pluginKey: string
    source: string
  }): Promise<{ bots: PluginChannelBotSummary[] }>
  updateBotConfig(input: {
    pluginKey: string
    source: string
    botId: string
    config: Record<string, unknown>
  }): Promise<void>
}

/** Everything a channel worker reaches: its conversation seam (1.11) and the rest of a
 *  conversation (1.12). */
export type PluginChannelHostServices = PluginChannelConversationHostServices &
  PluginChannelBridgeHostServices

const api = PLUGIN_HOST_API

function channels(services: {
  channels?: PluginChannelHostServices | null
}): PluginChannelHostServices {
  if (!services.channels) {
    throw new PluginHostCallError('unavailable', 'Bot channels are unavailable on this host')
  }
  return services.channels
}

type ChannelHostMethodName = Exclude<
  Extract<PluginHostMethodName, keyof typeof PLUGIN_CHANNEL_HOST_API>,
  keyof typeof PLUGIN_CHANNEL_BRIDGE_API
>

export const PLUGIN_CHANNEL_HANDLERS: Record<ChannelHostMethodName, BoundPluginHostMethod> = {
  'channel.register': bind(api['channel.register'], async (params, { pluginId, services }) =>
    channels(services).register({
      pluginKey: pluginId,
      source: params.source,
      ...(params.accounts ? { accounts: params.accounts } : {}),
      ...(params.status ? { status: params.status } : {})
    })
  ),
  'channel.statusChanged': bind(
    api['channel.statusChanged'],
    async (params, { pluginId, services }) => {
      await channels(services).statusChanged({
        pluginKey: pluginId,
        source: params.source,
        status: params.status
      })
      return { ok: true as const }
    }
  ),
  'channel.seam.start': bind(api['channel.seam.start'], async (params, { pluginId, services }) =>
    channels(services).start({
      pluginKey: pluginId,
      source: params.source,
      externalId: params.externalId,
      deliveryId: params.deliveryId,
      ...(params.account ? { account: params.account } : {}),
      ...(params.routeKind ? { routeKind: params.routeKind } : {}),
      botId: params.botId,
      agent: params.agent,
      ...(params.agentOverride ? { agentOverride: params.agentOverride } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      prompt: params.prompt,
      ...(params.laneId ? { laneId: params.laneId } : {}),
      ...(params.asker ? { asker: params.asker } : {}),
      ...(params.note ? { note: params.note } : {})
    })
  ),
  'channel.seam.send': bind(api['channel.seam.send'], async (params, { pluginId, services }) =>
    channels(services).send({
      pluginKey: pluginId,
      source: params.source,
      externalId: params.externalId,
      deliveryId: params.deliveryId,
      ...(params.account ? { account: params.account } : {}),
      ...(params.routeKind ? { routeKind: params.routeKind } : {}),
      text: params.text,
      ...(params.asker ? { asker: params.asker } : {}),
      ...(params.note ? { note: params.note } : {})
    })
  ),
  'channel.seam.readMute': bind(
    api['channel.seam.readMute'],
    async (params, { pluginId, services }) =>
      await channels(services).readMute({
        pluginKey: pluginId,
        source: params.source,
        externalId: params.externalId
      })
  ),
  'channel.bots.list': bind(api['channel.bots.list'], async (params, { pluginId, services }) =>
    channels(services).listBots({ pluginKey: pluginId, source: params.source })
  ),
  'channel.bots.updateConfig': bind(
    api['channel.bots.updateConfig'],
    async (params, { pluginId, services }) => {
      await channels(services).updateBotConfig({
        pluginKey: pluginId,
        source: params.source,
        botId: params.botId,
        config: params.config
      })
      return { ok: true as const }
    }
  )
}
