import { isAvailableChannelSource } from '../../shared/connectors/external-conversation-link'
import { localChannelFacts } from './local-channel-facts'
import {
  isLocalChannelSource,
  type LocalChannelCapabilities,
  type LocalChannelCatalogEntry,
  type LocalChannelDescriptor,
  type LocalChannelDownloadResult,
  type LocalChannelProvider,
  type LocalChannelSettingsActionInput,
  type LocalChannelSource,
  type LocalChannelStatusSummary
} from '../../shared/connectors/local-channel-contract'

export type ChannelDispatchRoute =
  | { kind: 'local'; adapter: LocalChannelProvider }
  | { kind: 'cloud' }

type ShownChannel = {
  provider: LocalChannelProvider
  descriptor: LocalChannelDescriptor
}

const HIDDEN_CAPABILITIES: LocalChannelCapabilities = {
  outbox: false,
  leaveThread: false,
  askerImages: false,
  itemTopics: false
}

/**
 * Registry of locally hosted channel providers, mounted alongside `ConnectorCloud`. Sources
 * registered here dispatch locally; every other source keeps going through `ConnectorCloud`. A
 * provider may be built in or contributed by a plugin, and the rest of Orca asks the registry
 * instead of naming a channel.
 *
 * A plugin may take a source over from the provider Orca ships (`takeOverBuiltIn`): the built-in one
 * is held aside, still mounted when the plugin goes away, so disabling the plugin falls back to it.
 * `takeover` is how a built-in runtime learns to stand down and not open a second connection.
 */
export class LocalChannelRegistry {
  private readonly adapters = new Map<LocalChannelSource, LocalChannelProvider>()
  private readonly builtIns = new Map<LocalChannelSource, ShownChannel>()
  private readonly changeListeners = new Set<() => void>()
  private readonly facts = localChannelFacts()

  register(
    provider: LocalChannelProvider,
    descriptor?: LocalChannelDescriptor,
    options: { takeOverBuiltIn?: boolean; asFallback?: boolean } = {}
  ): () => void {
    if (!isAvailableChannelSource(provider.source)) {
      throw new Error(`not a local channel source: ${String(provider.source)}`)
    }
    const source = provider.source
    const held = this.adapters.get(source)
    if (held === provider) {
      this.mount(provider, descriptor)
      this.changed()
      return () => this.release(source, provider)
    }
    if (held && options.asFallback === true) {
      const owner = this.described(held, source).pluginKey
      // A plugin already serves it: the built-in provider waits aside, as if it had been taken over.
      if (owner !== undefined) {
        this.builtIns.set(source, { provider, descriptor: this.described(provider, source) })
        this.changed()
        return () => {
          if (this.builtIns.get(source)?.provider === provider) {
            this.builtIns.delete(source)
            this.changed()
          }
        }
      }
    }
    if (options.takeOverBuiltIn === true && held) {
      const owner = this.described(held, source).pluginKey
      if (owner === undefined) {
        this.builtIns.set(source, { provider: held, descriptor: this.described(held, source) })
      }
    }
    this.mount(provider, descriptor)
    this.changed()
    return () => this.release(source, provider)
  }

  private release(source: LocalChannelSource, provider: LocalChannelProvider): void {
    // Only the provider that is still registered may unmount its source's facts.
    if (this.adapters.get(source) !== provider) {
      return
    }
    this.unmount(source)
    const aside = this.builtIns.get(source)
    if (aside) {
      this.builtIns.delete(source)
      this.mount(aside.provider, aside.descriptor)
    }
    this.changed()
  }

  unregister(source: LocalChannelSource): void {
    this.adapters.delete(source)
    this.builtIns.delete(source)
    this.facts.drop(source)
    this.changed()
  }

  /** A source a plugin serves instead of the provider Orca ships, named by the plugin that took it. */
  takeover(source: string): { pluginKey: string } | null {
    const provider = this.get(source)
    const owner = provider ? this.described(provider, source).pluginKey : undefined
    return owner !== undefined && this.builtIns.has(source) ? { pluginKey: owner } : null
  }

  /** Mounted providers changed: taken over, released, or added. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  private changed(): void {
    for (const listener of this.changeListeners) {
      try {
        listener()
      } catch (error) {
        console.warn('[local-channel] a mount change listener failed', error)
      }
    }
  }

  private described(provider: LocalChannelProvider, source: string): LocalChannelDescriptor {
    return (
      provider.descriptor ?? {
        source,
        displayName: source,
        capabilities: HIDDEN_CAPABILITIES
      }
    )
  }

  private mount(provider: LocalChannelProvider, descriptor?: LocalChannelDescriptor): void {
    this.adapters.set(provider.source, provider)
    this.facts.remount(provider.source, provider, descriptor)
  }

  private unmount(source: LocalChannelSource): void {
    this.adapters.delete(source)
    this.facts.drop(source)
  }

  get(source: string): LocalChannelProvider | null {
    if (!isLocalChannelSource(source)) {
      return null
    }
    return this.adapters.get(source) ?? null
  }

  has(source: string): boolean {
    return isLocalChannelSource(source) && this.adapters.has(source)
  }

  list(): LocalChannelProvider[] {
    return [...this.adapters.values()]
  }

  /** The channels a connector list may show, each one's own words; nothing channel-specific. */
  catalog(): LocalChannelCatalogEntry[] {
    return this.shown().map(({ descriptor }) => ({
      source: descriptor.source,
      displayName: descriptor.displayName,
      capabilities: descriptor.capabilities,
      ...(descriptor.pluginKey ? { pluginKey: descriptor.pluginKey } : {}),
      ...(descriptor.settingsPanelId ? { settingsPanelId: descriptor.settingsPanelId } : {})
    }))
  }

  /** One channel's own description, or the least it could do when it declared none. */
  describe(source: string): LocalChannelDescriptor | null {
    const provider = this.get(source)
    return provider ? this.described(provider, source) : null
  }

  capabilities(source: string): LocalChannelCapabilities | null {
    return this.describe(source)?.capabilities ?? null
  }

  /** Every provider that can answer `capability`, so callers never look for a channel by name. */
  withCapability(capability: keyof LocalChannelCapabilities): LocalChannelProvider[] {
    return [...this.adapters.values()].filter((provider) => {
      const declared = provider.descriptor?.capabilities ?? HIDDEN_CAPABILITIES
      return declared[capability] === true
    })
  }

  /** A channel's outbox account for a conversation: its only account, or the id naming the conversation. */
  outboxAccountFor(conversation: { source: string; externalId: string }): string | null {
    const provider = this.get(conversation.source)
    if (!provider || !this.described(provider, conversation.source).capabilities.outbox) {
      return null
    }
    const accounts = provider.outboxAccounts?.() ?? []
    if (accounts.length === 0) {
      return null
    }
    const prefix = `${provider.source}:`
    const matched = accounts.filter((account) => {
      const id = account.startsWith(prefix) ? account.slice(prefix.length) : ''
      return (
        id.length > 0 &&
        (conversation.externalId === id || conversation.externalId.startsWith(`${id}:`))
      )
    })
    if (matched.length === 1) {
      return matched[0] ?? null
    }
    return matched.length === 0 && accounts.length === 1 ? (accounts[0] ?? null) : null
  }

  /** A channel-agnostic status for a Bot's row; null when the channel cannot answer. */
  async statusSummary(botId: string, source: string): Promise<LocalChannelStatusSummary | null> {
    const provider = this.get(source)
    if (!provider) {
      return null
    }
    if (provider.statusSummary) {
      return await provider.statusSummary(botId)
    }
    const status = await provider.status(botId)
    if (!status) {
      return null
    }
    return {
      configured: status.hasSecret,
      enabled: true,
      connected: status.connected,
      state: status.state,
      ...(status.botName ? { subtitle: status.botName } : {}),
      ...(status.lastError ? { lastError: status.lastError } : {})
    }
  }

  async invokeSettingsAction(
    source: string,
    input: LocalChannelSettingsActionInput
  ): Promise<unknown> {
    const provider = this.get(source)
    if (!provider?.invokeSettingsAction) {
      throw new Error(`the ${source} channel has no settings actions`)
    }
    return await provider.invokeSettingsAction(input)
  }

  threadKeyOfRef(source: string, messageRef: string | undefined) {
    return this.get(source)?.threadKeyOfRef?.(messageRef) ?? null
  }

  wakingMessageRef(source: string, conversation: { source: string; externalId: string }) {
    return this.get(source)?.wakingMessageRef?.(conversation) ?? null
  }

  canLeaveThread(source: string, key: { source: string; externalId: string }) {
    return this.get(source)?.canLeaveThread?.(key) ?? false
  }

  /** Tells every provider that can sync Bot Items which items changed. */
  notifyItemsChanged(items: readonly { uid: string; ownerBotId?: string }[]): void {
    for (const provider of this.withCapability('itemTopics')) {
      try {
        provider.onItemsChanged?.(items)
      } catch (error) {
        console.warn(`[local-channel:${provider.source}] could not handle items`, error)
      }
    }
  }

  async notifyBotsChanged(): Promise<void> {
    await Promise.all(
      this.list().map(async (provider) => {
        try {
          await provider.onBotsChanged?.()
        } catch (error) {
          console.warn(`[local-channel:${provider.source}] could not reconcile`, error)
        }
      })
    )
  }

  async drainAllReplies(): Promise<void> {
    await Promise.all(
      this.withCapability('outbox').map(async (adapter) => {
        try {
          await adapter.drainReplies?.()
        } catch (error) {
          console.warn(`[local-channel:${adapter.source}] failed to drain replies`, error)
        }
      })
    )
  }

  async stopAll(): Promise<void> {
    await Promise.all(
      [...this.adapters.values()].map(async (adapter) => {
        try {
          await adapter.stop?.()
        } catch (error) {
          console.warn(`[local-channel:${adapter.source}] failed to stop cleanly`, error)
        }
      })
    )
  }

  private shown(): ShownChannel[] {
    return [...this.adapters.values()].flatMap((provider): ShownChannel[] => {
      const descriptor = this.describe(provider.source)
      return descriptor ? [{ provider, descriptor }] : []
    })
  }
}

/** Dual-path dispatcher: registered local providers take precedence; everything else uses Orca Cloud. */
export function resolveChannelDispatch(
  registry: Pick<LocalChannelRegistry, 'get'> | null | undefined,
  source: string
): ChannelDispatchRoute {
  const adapter = registry?.get(source) ?? null
  return adapter ? { kind: 'local', adapter } : { kind: 'cloud' }
}

export function createLocalAskerImageReader(registry: Pick<LocalChannelRegistry, 'get'>): (
  request: {
    botId: string
    ref: string
    fileId: string
    conversation: { source: string; externalId: string }
  },
  signal: AbortSignal
) => Promise<LocalChannelDownloadResult | null> {
  return async ({ botId, ref, fileId, conversation }, signal) => {
    const adapter = registry.get(conversation.source)
    if (!adapter?.downloadAskerImage) {
      return null
    }
    return await adapter.downloadAskerImage(
      {
        botId,
        ref,
        fileId,
        conversation: { source: conversation.source, externalId: conversation.externalId }
      },
      signal
    )
  }
}
