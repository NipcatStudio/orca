import type { BotItemExternalSync } from '../../../../shared/bots/bot-items'
import { PLUGIN_HOST_API } from '../../../../shared/plugins/workers/plugin-host-api'
import type { PluginHostMethodName } from '../../../../shared/plugins/workers/plugin-host-api'
import type {
  PLUGIN_CHANNEL_BRIDGE_API,
  PluginChannelAttachmentInput,
  PluginChannelBotItemEventRow,
  PluginChannelBotItemRow
} from '../../../../shared/plugins/workers/plugin-host-api-channel-bridge'
import type {
  PluginChannelDeliveryOutcome,
  PluginChannelHostServices
} from './plugin-host-channel-method-bindings'
import { PluginHostCallError } from './plugin-host-call-scope'
import { bind, type BoundPluginHostMethod } from './plugin-host-method-bind'

/**
 * The host's side of Host API 1.12 `channel.*`: the rest of a conversation a channel's worker
 * drives — answering a prompt, watching the seam, Bot Items and attachments. Implemented in
 * `plugin-channel-host-services.ts`; absent where no runtime (or no Bot channels) exists.
 *
 * Bot Items calls name a Bot instead of a source: the host checks the Bot's own configuration
 * grants the calling plugin one of the channels it hosts, so a worker only touches Bots that
 * already run its channel.
 */
export type PluginChannelBridgeHostServices = {
  /** Answers the thread's prompt as clicking its decision card would. */
  answerPrompt(input: {
    pluginKey: string
    source: string
    externalId: string
    promptId: string
    optionId?: string
    text?: string
  }): Promise<PluginChannelDeliveryOutcome>
  /** Delivers this channel's conversations to the worker as `channel.seamEvent` calls. */
  watch(input: {
    pluginKey: string
    source: string
    progress?: 'status' | 'thinking'
  }): Promise<void>
  unwatch(input: { pluginKey: string; source: string }): Promise<void>
  /** A turn's reply or end reached the thread: the line Orca owes may post now. */
  leaveLines(input: {
    pluginKey: string
    source: string
    externalId: string
    kind: 'reply' | 'turn-ended'
    turnId?: number
  }): Promise<void>
  readLink(input: {
    pluginKey: string
    source: string
    externalId: string
  }): Promise<{ linked: boolean; botId?: string; sessionId?: string; muted: boolean }>
  listItems(input: {
    pluginKey: string
    botId: string
    limit: number
    cursor?: { at: number; number: number }
    openOnly: boolean
  }): Promise<{ items: PluginChannelBotItemRow[] }>
  getItem(input: {
    pluginKey: string
    itemUid: string
  }): Promise<{ item: PluginChannelBotItemRow | null }>
  itemEvents(input: {
    pluginKey: string
    itemUid: string
    afterEventId: number
    limit: number
  }): Promise<{ events: PluginChannelBotItemEventRow[] }>
  itemViews(input: {
    pluginKey: string
    itemUids: readonly string[]
  }): Promise<{ items: Record<string, unknown>[] }>
  botLanes(input: {
    pluginKey: string
    botId: string
  }): Promise<{ lanes: Record<string, unknown>[] }>
  addItem(input: {
    externalSync?: BotItemExternalSync
    pluginKey: string
    botId: string
    laneId: string | null
    title: string
    text: string
    imagePaths?: readonly string[]
    images?: readonly PluginChannelAttachmentInput[]
    requestId?: string
  }): Promise<{ itemUid: string; eventId: number | null }>
  setItemExternalSync(input: {
    pluginKey: string
    itemUid: string
    externalSync: BotItemExternalSync
  }): Promise<{ item: PluginChannelBotItemRow }>
  commentItem(input: {
    pluginKey: string
    botId: string
    itemUid: string
    text: string
    imagePaths?: readonly string[]
    images?: readonly PluginChannelAttachmentInput[]
    requestId?: string
    questionId?: string
  }): Promise<{ eventId: number | null }>
  storeAttachments(input: {
    pluginKey: string
    files: readonly PluginChannelAttachmentInput[]
  }): Promise<{ paths: string[] }>
  readAttachment(input: {
    pluginKey: string
    path: string
  }): Promise<{ bytes: string; name: string; mimeType?: string }>
}

const api = PLUGIN_HOST_API

function channels(services: {
  channels?: PluginChannelHostServices | null
}): PluginChannelHostServices {
  if (!services.channels) {
    throw new PluginHostCallError('unavailable', 'Bot channels are unavailable on this host')
  }
  return services.channels
}

type BridgeHostMethodName = Extract<PluginHostMethodName, keyof typeof PLUGIN_CHANNEL_BRIDGE_API>

const OK = { ok: true } as const

export const PLUGIN_CHANNEL_BRIDGE_HANDLERS: Record<BridgeHostMethodName, BoundPluginHostMethod> = {
  'channel.seam.answerPrompt': bind(
    api['channel.seam.answerPrompt'],
    async (params, { pluginId, services }) =>
      await channels(services).answerPrompt({
        pluginKey: pluginId,
        source: params.source,
        externalId: params.externalId,
        promptId: params.promptId,
        ...(params.optionId ? { optionId: params.optionId } : {}),
        ...(params.text ? { text: params.text } : {})
      })
  ),
  'channel.seam.watch': bind(api['channel.seam.watch'], async (params, { pluginId, services }) => {
    await channels(services).watch({
      pluginKey: pluginId,
      source: params.source,
      ...(params.progress ? { progress: params.progress } : {})
    })
    return OK
  }),
  'channel.seam.unwatch': bind(
    api['channel.seam.unwatch'],
    async (params, { pluginId, services }) => {
      await channels(services).unwatch({ pluginKey: pluginId, source: params.source })
      return OK
    }
  ),
  'channel.seam.leaveLines': bind(
    api['channel.seam.leaveLines'],
    async (params, { pluginId, services }) => {
      await channels(services).leaveLines({
        pluginKey: pluginId,
        source: params.source,
        externalId: params.externalId,
        kind: params.kind,
        ...(params.turnId === undefined ? {} : { turnId: params.turnId })
      })
      return OK
    }
  ),
  'channel.seam.readLink': bind(
    api['channel.seam.readLink'],
    async (params, { pluginId, services }) =>
      await channels(services).readLink({
        pluginKey: pluginId,
        source: params.source,
        externalId: params.externalId
      })
  ),
  'channel.botItems.list': bind(
    api['channel.botItems.list'],
    async (params, { pluginId, services }) =>
      await channels(services).listItems({
        pluginKey: pluginId,
        botId: params.botId,
        limit: params.limit,
        ...(params.cursor ? { cursor: params.cursor } : {}),
        openOnly: params.openOnly
      })
  ),
  'channel.botItems.get': bind(
    api['channel.botItems.get'],
    async (params, { pluginId, services }) =>
      await channels(services).getItem({ pluginKey: pluginId, itemUid: params.itemUid })
  ),
  'channel.botItems.events': bind(
    api['channel.botItems.events'],
    async (params, { pluginId, services }) =>
      await channels(services).itemEvents({
        pluginKey: pluginId,
        itemUid: params.itemUid,
        afterEventId: params.afterEventId,
        limit: params.limit
      })
  ),
  'channel.botItems.views': bind(
    api['channel.botItems.views'],
    async (params, { pluginId, services }) =>
      await channels(services).itemViews({ pluginKey: pluginId, itemUids: params.itemUids })
  ),
  'channel.botItems.lanes': bind(
    api['channel.botItems.lanes'],
    async (params, { pluginId, services }) =>
      await channels(services).botLanes({ pluginKey: pluginId, botId: params.botId })
  ),
  'channel.botItems.add': bind(
    api['channel.botItems.add'],
    async (params, { pluginId, services }) =>
      await channels(services).addItem({
        pluginKey: pluginId,
        botId: params.botId,
        laneId: params.laneId,
        ...(params.externalSync ? { externalSync: params.externalSync } : {}),
        title: params.title,
        text: params.text,
        ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
        ...(params.images ? { images: params.images } : {}),
        ...(params.requestId ? { requestId: params.requestId } : {})
      })
  ),
  'channel.botItems.setExternalSync': bind(
    api['channel.botItems.setExternalSync'],
    async (params, { pluginId, services }) =>
      await channels(services).setItemExternalSync({ pluginKey: pluginId, ...params })
  ),
  'channel.botItems.comment': bind(
    api['channel.botItems.comment'],
    async (params, { pluginId, services }) =>
      await channels(services).commentItem({
        pluginKey: pluginId,
        botId: params.botId,
        itemUid: params.itemUid,
        text: params.text,
        ...(params.imagePaths ? { imagePaths: params.imagePaths } : {}),
        ...(params.images ? { images: params.images } : {}),
        ...(params.requestId ? { requestId: params.requestId } : {}),
        ...(params.questionId ? { questionId: params.questionId } : {})
      })
  ),
  'channel.attachments.store': bind(
    api['channel.attachments.store'],
    async (params, { pluginId, services }) =>
      await channels(services).storeAttachments({ pluginKey: pluginId, files: params.files })
  ),
  'channel.attachments.read': bind(
    api['channel.attachments.read'],
    async (params, { pluginId, services }) =>
      await channels(services).readAttachment({ pluginKey: pluginId, path: params.path })
  )
}
