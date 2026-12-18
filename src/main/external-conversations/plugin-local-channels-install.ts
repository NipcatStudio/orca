import { pluginApprovedRevision } from '../plugins/workers/worker-admission/plugin-resident-worker'
import {
  isInvalidDiscoveredPlugin,
  type DiscoveredPlugin,
  type ValidDiscoveredPlugin
} from '../plugins/discovery/plugin-discovery'
import type { PluginChangeEvent } from '../../shared/plugins/events/plugin-change-event'
import type {
  PluginChannelBotSummary,
  PluginChannelDeliveryOutcome,
  PluginChannelHostServices
} from '../plugins/workers/host-api/plugin-host-channel-method-bindings'
import type { Bot } from '../../shared/bot-types'
import type { PluginWorkerHandle } from '../plugins/workers/parent-process/plugin-host-process-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { ConnectorReplyJournal } from '../connector-cloud/connector-reply-outbox'
import { findLink, reconcileDuplicateConversationLinks } from './external-conversation-links'
import { configuredDmOwner, outboxDmOwner } from './local-channel-dm-owner'
import { readThreadMute } from './external-conversation-link-writes'
import {
  PluginLocalChannelProvider,
  pluginChannelDeclarationsOf,
  type PluginChannelDeclaration
} from './plugin-local-channel-provider'
import type { LocalChannelRegistry } from './local-channel-registry'
import { pluginChannelWorkerCalls } from './plugin-channel-worker-calls'
import { pluginChannelBridgeServices } from './plugin-channel-host-services'

/** The parts of `PluginService` a channel install needs; absent in a host with no plugins. */
export type LocalChannelPluginHost = {
  getDiscovered(): readonly DiscoveredPlugin[]
  isApprovedPlugin(plugin: ValidDiscoveredPlugin): boolean
  onChanged(listener: (event: PluginChangeEvent) => void): () => void
  findApprovedPlugin(pluginKey: string): ValidDiscoveredPlugin | null
  workerState(pluginKey: string): { state: string }
  eventDelivery: {
    ensureWorker(plugin: ValidDiscoveredPlugin): Promise<PluginWorkerHandle>
  }
  captureLog(pluginKey: string): (level: 'info' | 'warn' | 'error', line: string) => void
}

type InstalledChannel = {
  pluginKey: string
  revision: string
  provider: PluginLocalChannelProvider
  unregister: () => void
}

function deliveryOutcome(
  delivery: { outcome: 'accepted' | 'refused' | 'unknown'; reason?: string },
  sessionId: string | undefined
): PluginChannelDeliveryOutcome {
  return {
    outcome: delivery.outcome === 'accepted' ? 'started' : 'refused',
    ...(delivery.reason ? { reason: delivery.reason } : {}),
    ...(sessionId ? { sessionId } : {})
  }
}

/**
 * Mounts the channels approved plugins declare on this host, and answers the `channel.*` host API a
 * plugin worker calls. A plugin that declares a source the provider Orca ships serves takes it over:
 * the built-in one is held aside and its runtime is told to stand down, so one Bot never runs two
 * connections to the same channel. Disabling the plugin puts the built-in one back.
 */
export function installPluginLocalChannels(
  service: LocalChannelPluginHost,
  runtime: OrcaRuntimeService
): PluginChannelHostServices | null {
  const registry: LocalChannelRegistry | null = runtime.getLocalChannelRegistry?.() ?? null
  if (!registry) {
    return null
  }
  const installed = new Map<string, InstalledChannel>()
  const journal = (): ConnectorReplyJournal | null =>
    getStructuredAgentSessionHost()?.deps.store.connectorReplies() ?? null
  const calls = pluginChannelWorkerCalls(service)
  const store = () => runtime.requireStore()
  const bots = () => store()?.getBots?.() ?? []
  const channelsOf = (pluginKey: string): InstalledChannel[] =>
    [...installed.values()].filter((entry) => entry.pluginKey === pluginKey)
  const runsChannel = (bot: Bot, source: string): boolean =>
    Object.hasOwn(bot.localChannels ?? {}, source)

  const reconcile = (): void => {
    const declared = new Map<string, PluginChannelDeclaration & { revision: string }>()
    for (const plugin of service.getDiscovered()) {
      if (isInvalidDiscoveredPlugin(plugin) || !service.isApprovedPlugin(plugin)) {
        continue
      }
      if (!plugin.manifest.capabilities.some((kind) => kind.kind === 'bots:channel')) {
        continue
      }
      for (const declaration of pluginChannelDeclarationsOf(plugin)) {
        // First declared wins: two plugins claiming one source is the loader's to refuse, not a swap.
        if (!declared.has(declaration.source)) {
          declared.set(declaration.source, {
            ...declaration,
            revision: pluginApprovedRevision(plugin)
          })
        }
      }
    }
    for (const [source, entry] of installed) {
      const next = declared.get(source)
      if (next?.pluginKey !== entry.pluginKey || next.revision !== entry.revision) {
        bridge.stopWatching(source)
        entry.provider.stop()
        entry.unregister()
        installed.delete(source)
      }
    }
    for (const [source, declaration] of declared) {
      if (installed.has(source)) {
        continue
      }
      const owner = registry.describe(source)?.pluginKey
      // Another plugin's channel stays its own; the built-in one steps aside (plugin-first).
      if (registry.has(source) && owner !== undefined && owner !== declaration.pluginKey) {
        continue
      }
      const loaded = store()
      const removed = reconcileDuplicateConversationLinks(loaded, source, (link) =>
        configuredDmOwner(loaded, link)
      )
      if (removed) {
        console.warn(`[${source}] removed ${removed} duplicate conversation links`)
      }
      const provider = new PluginLocalChannelProvider({
        dmOwner: (row) =>
          outboxDmOwner(store(), row, async () => {
            const reads = await getStructuredAgentSessionHost()?.journalReads(row.sessionId)
            const body = await reads?.submissionBody(row.messageId, { family: true })
            return body?.asker?.place.kind === 'direct_message'
          }),
        declaration,
        callWorker: (method, params) => calls.call(declaration.pluginKey, method, source, params),
        journal,
        hostName: () => runtime.readMachineName(),
        onOutboxSettled: (conversation) => {
          calls.notify(declaration.pluginKey, 'outboxSettled', source, conversation)
          runtime.notifyBotsChanged({ kinds: ['settings'] })
        }
      })
      const unregister = registry.register(provider, provider.descriptor, {
        takeOverBuiltIn: true
      })
      installed.set(source, {
        pluginKey: declaration.pluginKey,
        revision: declaration.revision,
        provider,
        unregister
      })
    }
  }

  const requireChannel = (pluginKey: string, source: string): InstalledChannel => {
    const entry = installed.get(source)
    if (!entry || entry.pluginKey !== pluginKey) {
      throw new Error(`this plugin does not host the ${source} channel on this machine`)
    }
    return entry
  }

  const bridge = pluginChannelBridgeServices({
    runtime,
    calls,
    requireChannel,
    botsOf: (pluginKey) => {
      const sources = channelsOf(pluginKey).map((entry) => entry.provider.source)
      return bots().filter((bot) => sources.some((source) => runsChannel(bot, source)))
    },
    items: () => runtime.botItems.store(),
    lanes: (botId) => (store().getBotLanes?.().lanes ?? []).filter((lane) => lane.botId === botId)
  })
  service.onChanged(reconcile)
  runtime.onBotsWritten(() => {
    for (const [source, entry] of installed) {
      calls.notify(entry.pluginKey, 'botsChanged', source, {})
    }
  })
  runtime.onClientEvent(
    (event) => {
      if (event.type !== 'botsChanged') {
        return
      }
      for (const [source, entry] of installed) {
        if (!entry.provider.descriptor.capabilities.itemTopics) {
          continue
        }
        // Lane edits change inherited policies without writing bot or item rows.
        if (event.kinds?.includes('bot') && event.kinds.includes('items')) {
          calls.notify(entry.pluginKey, 'botsChanged', source, {})
        }
        if (!event.itemUids) {
          continue
        }
        const items = bots()
          .filter((bot) => runsChannel(bot, source))
          .flatMap(({ id }) => (event.itemUids?.[id] ?? []).map((uid) => ({ uid, ownerBotId: id })))
        if (items.length) {
          calls.notify(entry.pluginKey, 'itemsChanged', source, items)
        }
      }
    },
    { consumesTerminalSideEffects: false }
  )
  reconcile()

  return {
    ...bridge.services,
    async register(input) {
      const entry = requireChannel(input.pluginKey, input.source)
      entry.provider.announce({
        ...(input.accounts ? { accounts: input.accounts } : {}),
        ...(input.status ? { status: input.status } : {})
      })
      if (entry.provider.descriptor.capabilities.outbox) {
        void entry.provider.drainReplies()
      }
      const botIds = bots()
        .filter((bot) => runsChannel(bot, input.source))
        .map((bot) => bot.id)
      return { botIds, displayName: entry.provider.descriptor.displayName }
    },
    async statusChanged(input) {
      const entry = requireChannel(input.pluginKey, input.source)
      entry.provider.announce({ status: input.status })
      runtime.notifyBotsChanged({ kinds: ['settings'] })
    },
    async start(input) {
      const { provider } = requireChannel(input.pluginKey, input.source)
      runtime.bots.assertEnabled()
      const seam = runtime.getExternalConversationSeam?.()
      if (!seam) {
        throw new Error('connectors are off on this host')
      }
      const bot = bots().find((candidate) => candidate.id === input.botId)
      if (!bot || !runsChannel(bot, input.source)) {
        throw new Error(`no Bot named ${input.botId}`)
      }
      const key = { source: input.source, externalId: input.externalId }
      const target =
        input.laneId !== undefined
          ? { kind: 'bot-lane' as const, botId: bot.id, laneId: input.laneId }
          : { kind: 'bot' as const, botId: bot.id }
      const overrides = {
        ...(input.agentOverride ? { agent: input.agentOverride } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {})
      }
      const started = await seam.start(
        (await import('./external-conversation-runtime-host')).runtimeConversationHost(runtime),
        key,
        input.deliveryId,
        {
          agent: input.agent,
          target,
          prompt: input.prompt,
          reply: provider.replyAccount(input.account, input.routeKind),
          ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
          ...(input.asker ? { asker: input.asker } : {}),
          ...(input.note ? { note: input.note } : {})
        }
      )
      const sessionId = started.initial.outcome === 'accepted' ? readSessionId(key) : undefined
      return deliveryOutcome(started.initial, sessionId)
    },
    async send(input) {
      const { provider } = requireChannel(input.pluginKey, input.source)
      runtime.bots.assertEnabled()
      const seam = runtime.getExternalConversationSeam?.()
      if (!seam) {
        throw new Error('connectors are off on this host')
      }
      const key = { source: input.source, externalId: input.externalId }
      const delivery = await seam.send(
        (await import('./external-conversation-runtime-host')).runtimeConversationHost(runtime),
        key,
        input.deliveryId,
        {
          text: input.text,
          reply: provider.replyAccount(input.account, input.routeKind),
          ...(input.asker ? { asker: input.asker } : {}),
          ...(input.note ? { note: input.note } : {})
        }
      )
      return deliveryOutcome(delivery, readSessionId(key))
    },
    async readMute(input) {
      requireChannel(input.pluginKey, input.source)
      const loaded = store()
      const mute = loaded
        ? readThreadMute(loaded, { source: input.source, externalId: input.externalId })
        : null
      return mute && mute !== 'not_bot'
        ? { muted: mute.muted, botId: mute.botId }
        : { muted: false }
    },
    async listBots(input): Promise<{ bots: PluginChannelBotSummary[] }> {
      requireChannel(input.pluginKey, input.source)
      const saved = bots().map((bot) => ({
        id: bot.id,
        name: bot.name,
        paused: bot.paused,
        config: bot.localChannels?.[input.source] ?? null
      }))
      return { bots: saved }
    },
    async updateBotConfig(input) {
      requireChannel(input.pluginKey, input.source)
      await runtime.bots.update(input.botId, (saved) => ({
        localChannels: {
          ...saved.localChannels,
          [input.source]: input.config
        }
      }))
    }
  }

  function readSessionId(key: { source: string; externalId: string }): string | undefined {
    const loaded = store()
    return loaded ? findLink(loaded, key)?.link.sessionId : undefined
  }
}
