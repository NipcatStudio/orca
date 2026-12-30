import type { JournalConnectorReplyRouteKind } from '#shared/agent-session/journal/journal-connector-reply'
import { ConnectorActionResponse } from '#shared/connector-action-contract'
import type { PluginChannelWorkerMethod } from '#shared/plugins/workers/plugin-channel-worker-protocol'
import type { ConnectorReplyJournal } from '../../connector-cloud/connector-reply-outbox'
import type {
  LocalChannelCapabilities,
  LocalChannelConversationKey,
  LocalChannelDescriptor,
  LocalChannelDownloadResult,
  LocalChannelProvider,
  LocalChannelSendReplyInput,
  LocalChannelSendReplyResult,
  LocalChannelSettingsActionInput,
  LocalChannelStatus,
  LocalChannelStatusSummary
} from '#shared/connectors/local-channel-contract'
import type { ValidDiscoveredPlugin } from '../discovery/plugin-discovery'
import {
  LocalChannelReplyOutbox,
  type LocalChannelReplyOutboxDeps
} from '../../external-conversations/local-channel-reply-outbox'

/** One channel a plugin's manifest declares (`contributes.localChannels`). */
export type PluginChannelDeclaration = {
  pluginKey: string
  source: string
  displayName: string
  settingsPanelId?: string
  linkHosts?: readonly string[]
  capabilities: LocalChannelCapabilities
}

/** A plugin's declared channels, as its approved manifest says them. */
export function pluginChannelDeclarationsOf(
  plugin: ValidDiscoveredPlugin
): PluginChannelDeclaration[] {
  return plugin.manifest.contributes.localChannels.map((channel) => ({
    pluginKey: plugin.pluginKey,
    source: channel.source,
    displayName: channel.displayName,
    ...(channel.settingsPanelId ? { settingsPanelId: channel.settingsPanelId } : {}),
    ...(channel.linkHosts ? { linkHosts: channel.linkHosts } : {}),
    capabilities: channel.capabilities satisfies LocalChannelCapabilities
  }))
}

const NOT_CONFIGURED: LocalChannelStatusSummary = {
  configured: false,
  enabled: true,
  connected: false,
  state: 'disconnected'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/**
 * The host's view of a channel a plugin's worker serves: a `LocalChannelProvider` that answers by
 * asking the worker, so the registry, the seam, the outbox and the CLI never learn which channel
 * this is. A channel that declares `outbox` also gets Orca's durable reply queue, keyed to the
 * accounts the worker names.
 */
export class PluginLocalChannelProvider implements LocalChannelProvider {
  readonly source: string
  readonly descriptor: LocalChannelDescriptor
  private summary: LocalChannelStatusSummary = NOT_CONFIGURED
  private accounts: readonly string[] = []
  private readonly outbox: LocalChannelReplyOutbox | null

  constructor(
    private readonly input: {
      declaration: PluginChannelDeclaration
      callWorker: (method: PluginChannelWorkerMethod, params: unknown) => Promise<unknown>
      journal: () => ConnectorReplyJournal | null
      hostName: () => string
      dmOwner?: LocalChannelReplyOutboxDeps['dmOwner']
      onOutboxSettled?: (conversation: { source: string; externalId: string }) => void
    }
  ) {
    const { declaration } = input
    this.source = declaration.source
    this.descriptor = {
      source: declaration.source,
      displayName: declaration.displayName,
      capabilities: declaration.capabilities,
      pluginKey: declaration.pluginKey,
      ...(declaration.settingsPanelId ? { settingsPanelId: declaration.settingsPanelId } : {}),
      ...(declaration.linkHosts ? { linkHosts: declaration.linkHosts } : {})
    }
    this.outbox = declaration.capabilities.outbox
      ? new LocalChannelReplyOutbox({
          source: declaration.source,
          accounts: () => this.accounts,
          journal: input.journal,
          dmOwner: input.dmOwner,
          sendReply: (reply) => this.sendReply(reply),
          // The worker's own send API validates the key; a stable one makes a retry idempotent.
          replyId: ({ account, answerDeliveryId }) => `outbox:${account}:${answerDeliveryId}`,
          hostName: input.hostName,
          ...(input.onOutboxSettled ? { onSettled: input.onOutboxSettled } : {})
        })
      : null
  }

  /** What `channel.register` told the host, and the accounts the outbox delivers. */
  announce(input: { accounts?: readonly string[]; status?: LocalChannelStatusSummary }): void {
    if (input.accounts) {
      if (!input.accounts.every((account) => account.startsWith(`${this.source}:`))) {
        throw new Error('Account belongs to another channel')
      }
      this.accounts = [...new Set(input.accounts)]
    }
    if (input.status) {
      this.summary = input.status
    }
  }

  get statusSummaryCached(): LocalChannelStatusSummary {
    return this.summary
  }

  outboxAccounts(): readonly string[] {
    return this.accounts
  }

  replyAccount(
    account?: string,
    routeKind?: JournalConnectorReplyRouteKind
  ): { account: string; routeKind?: JournalConnectorReplyRouteKind } | undefined {
    if (!this.outbox) {
      return undefined
    }
    const selected = account ?? (this.accounts.length === 1 ? this.accounts[0] : undefined)
    if (!selected || !this.accounts.includes(selected)) {
      throw new Error('Name a registered channel account')
    }
    return { account: selected, ...(routeKind ? { routeKind } : {}) }
  }

  async status(botId?: string): Promise<LocalChannelStatus | null> {
    const answer = await this.input.callWorker('status', botId === undefined ? {} : { botId })
    const record = asRecord(answer)
    if (!record) {
      return null
    }
    const connected = asBoolean(record.connected) ?? this.summary.connected
    return {
      source: this.source,
      appId: asString(record.appId) ?? '',
      state: asString(record.state) ?? this.summary.state,
      connected,
      wsConnected: asBoolean(record.wsConnected) ?? connected,
      ...(asString(record.botOpenId) ? { botOpenId: asString(record.botOpenId) } : {}),
      ...(asString(record.botName) ? { botName: asString(record.botName) } : {}),
      whitelistedChats: typeof record.whitelistedChats === 'number' ? record.whitelistedChats : 0,
      hasSecret: asBoolean(record.hasSecret) ?? false,
      encryptedStorage: asBoolean(record.encryptedStorage) ?? false,
      readOnlyMode: asBoolean(record.readOnlyMode) ?? false,
      allowProactiveWrites: asBoolean(record.allowProactiveWrites) ?? false,
      ...(asString(record.lastError) ? { lastError: asString(record.lastError) } : {})
    }
  }

  async statusSummary(botId: string): Promise<LocalChannelStatusSummary | null> {
    const answer = await this.input.callWorker('statusSummary', { botId })
    const record = asRecord(answer)
    if (record) {
      return {
        configured: asBoolean(record.configured) ?? this.summary.configured,
        enabled: asBoolean(record.enabled) ?? this.summary.enabled,
        connected: asBoolean(record.connected) ?? false,
        state: asString(record.state) ?? 'disconnected',
        ...(asString(record.badgeText) ? { badgeText: asString(record.badgeText) } : {}),
        ...(asString(record.subtitle) ? { subtitle: asString(record.subtitle) } : {}),
        ...(asBoolean(record.needsOwner) ? { needsOwner: true } : {}),
        ...(asString(record.lastError) ? { lastError: asString(record.lastError) } : {})
      }
    }
    return this.summary
  }

  async sendReply(reply: LocalChannelSendReplyInput): Promise<LocalChannelSendReplyResult> {
    const answer = await this.input.callWorker('sendReply', {
      ...reply,
      // Buffers do not survive every transport; the worker gets plain bytes and names.
      files: reply.files?.map((file) => ({
        name: file.name,
        bytes: new Uint8Array(file.bytes),
        ...(file.mimeType ? { mimeType: file.mimeType } : {})
      }))
    })
    const record = asRecord(answer)
    if (record && asBoolean(record.ok) === true) {
      const status = asString(record.status)
      return {
        ok: true,
        status: status === 'queued' || status === 'gone' ? status : 'posted',
        ...(asString(record.messageId) ? { messageId: asString(record.messageId) } : {})
      }
    }
    const failure = asRecord(answer) ?? {}
    return {
      ok: false,
      error: asString(failure.error) ?? 'the channel could not send',
      status: typeof failure.status === 'number' ? failure.status : null,
      ...(asBoolean(failure.permanent) ? { permanent: true } : {})
    }
  }

  async act(input: Parameters<LocalChannelProvider['act']>[0]) {
    // A signal is not structured-clone-safe; the worker answers within its own timeout.
    const { signal: _signal, ...params } = input
    const answer = await this.input.callWorker('act', params)
    // The worker is third-party code: never hand an unvalidated shape to the connector seam.
    const parsed = ConnectorActionResponse.safeParse(answer)
    return parsed.success
      ? parsed.data
      : {
          ok: false as const,
          refusal: 'connector_refused',
          message: 'The channel returned an invalid connector action result.'
        }
  }

  async react(input: Parameters<LocalChannelProvider['react']>[0]) {
    const answer = await this.input.callWorker('react', input)
    const record = asRecord(answer)
    return asBoolean(record?.ok) === true
      ? { ok: true as const }
      : { ok: false as const, error: asString(record?.error) ?? 'the channel refused' }
  }

  async downloadAskerImage(
    input: {
      botId: string
      ref: string
      fileId: string
      conversation: LocalChannelConversationKey
    },
    _signal: AbortSignal
  ): Promise<LocalChannelDownloadResult | null> {
    const answer = await this.input.callWorker('downloadAskerImage', input)
    const record = asRecord(answer)
    const bytes = record?.bytes
    if (!(bytes instanceof Uint8Array) && typeof bytes !== 'string') {
      return null
    }
    return {
      bytes: typeof bytes === 'string' ? Buffer.from(bytes, 'base64') : Buffer.from(bytes),
      ...(asString(record?.name) ? { name: asString(record?.name) } : {}),
      ...(asString(record?.mimeType) ? { mimeType: asString(record?.mimeType) } : {})
    }
  }

  async threadKeyOfRef(messageRef?: string) {
    try {
      return asString(await this.input.callWorker('threadKeyOfRef', { messageRef })) ?? null
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'unknown_method') {
        return null
      }
      throw error
    }
  }

  async wakingMessageRef(conversation: LocalChannelConversationKey) {
    return asString(await this.input.callWorker('wakingMessageRef', { conversation })) ?? null
  }

  async canLeaveThread(conversation: LocalChannelConversationKey) {
    return (
      this.descriptor.capabilities.leaveThread &&
      (await this.input.callWorker('canLeaveThread', { conversation })) === true
    )
  }

  onThreadMuteChanged(conversation: LocalChannelConversationKey, muted: boolean) {
    void this.input
      .callWorker('threadMuteChanged', { conversation, muted })
      .catch((error: unknown) => console.warn('[local-channel] mute notification failed', error))
  }

  async invokeSettingsAction(input: LocalChannelSettingsActionInput): Promise<unknown> {
    return await this.input.callWorker('settingsInvoke', input)
  }

  async drainReplies(): Promise<void> {
    if (this.outbox) {
      await this.outbox.drain()
      return
    }
    await this.input.callWorker('drainReplies', {})
  }

  stop(): void {
    this.outbox?.stop()
  }
}
