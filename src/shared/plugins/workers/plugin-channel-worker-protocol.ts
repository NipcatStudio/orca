import { z } from 'zod'
import { LOCAL_CHANNEL_SOURCE_PATTERN } from '../../connectors/local-channel-contract'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'

/**
 * The host asking a channel plugin's worker to be the provider: status, sending, acting. The worker
 * registers one handler per method with `orca.channels.handle(name, handler)`; the host reaches it
 * through `WORKER_METHODS.channelCall` and `PluginLocalChannelProvider`.
 *
 * Params and results stay `unknown` on the wire and are validated by the host adapter that converts
 * them to the shared `LocalChannelProvider` types, so a channel's own payloads never gain a schema
 * in core.
 */
export const PLUGIN_CHANNEL_WORKER_METHODS = [
  /** `{ botId? }` → a `LocalChannelStatus`, or null. */
  'status',
  /** `{ botId }` → a `LocalChannelStatusSummary`, or null. */
  'statusSummary',
  /** `LocalChannelSendReplyInput` → a `LocalChannelSendReplyResult`. */
  'sendReply',
  /** `LocalChannelActInput` → a `ConnectorActionResponse`. */
  'act',
  /** `LocalChannelReactInput` → `{ ok: true }` or `{ ok: false, error }`. */
  'react',
  /** `{ botId, ref, fileId, conversation }` → `{ bytes, name?, mimeType? }` or null. */
  'downloadAskerImage',
  /** `{ messageRef }` → the thread key, or null. */
  'threadKeyOfRef',
  /** `{ conversation }` → the waking message ref, or null. */
  'wakingMessageRef',
  /** `{ conversation }` → whether this is a thread the bot may leave. */
  'canLeaveThread',
  /** `{ conversation, muted }`: a person muted or unmuted the thread in Orca. */
  'threadMuteChanged',
  /** A channel's own settings action (`bots.channels.invoke`). */
  'settingsInvoke',
  /** Bots, settings or conversations changed: reconcile now. */
  'botsChanged',
  /** The Bot Items that changed, so topics can follow. */
  'itemsChanged',
  /** Deliver whatever replies the channel itself owes (when it does not use Orca's outbox). */
  'drainReplies',
  /** A conversation on this channel: a prompt it may card, or a turn that ended. */
  'seamEvent',
  /** An answer Orca's outbox delivered for this channel; the card it was shown on may settle. */
  'outboxSettled',
  /** The host is shutting the channel down. */
  'stop'
] as const

export type PluginChannelWorkerMethod = (typeof PLUGIN_CHANNEL_WORKER_METHODS)[number]

const PLUGIN_CHANNEL_WORKER_METHOD_SET: ReadonlySet<string> = new Set(PLUGIN_CHANNEL_WORKER_METHODS)

export function isPluginChannelWorkerMethod(name: string): name is PluginChannelWorkerMethod {
  return PLUGIN_CHANNEL_WORKER_METHOD_SET.has(name)
}

/** One reverse call's payload; `method` is checked against the list before the worker sees it. */
export const pluginChannelWorkerCallParamsSchema = lazyZodSchema(() =>
  z.object({
    method: z.string().min(1).max(64).refine(isPluginChannelWorkerMethod, 'unknown channel method'),
    source: z.string().regex(LOCAL_CHANNEL_SOURCE_PATTERN),
    params: z.unknown().optional()
  })
)

export type PluginChannelWorkerCallParams = z.infer<typeof pluginChannelWorkerCallParamsSchema>

/** A handler a worker registers for one reverse method. */
export type PluginChannelWorkerHandler = (
  params: unknown,
  context: { source: string; signal: AbortSignal }
) => unknown

/** Bounds one reverse call: sending a message may wait on a network round trip. */
export const PLUGIN_CHANNEL_WORKER_CALL_TIMEOUT_MS = 120_000
