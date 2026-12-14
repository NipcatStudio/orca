// Host API 1.12 for a channel's worker: the rest of the conversation — a prompt answered, the seam
// watched, the "left this thread" line released — plus the Bot Items and attachments a topics bridge
// needs. Core owns the seam and the items; the worker owns its channel's own state.
import type { Bot } from '../../shared/bot-types'
import type { BotItemsRemote } from '../bots/bot-items-ops'
import type { PluginChannelBridgeHostServices } from '../plugins/workers/host-api/plugin-host-channel-bridge-method-bindings'
import { installedLeaveLines } from './external-conversation-leave-lines'
import { findLink } from './external-conversation-links'
import { readThreadMute } from './external-conversation-link-writes'
import { runtimeConversationHost } from './external-conversation-runtime-host'
import type { ConversationEvent, ConversationSnapshot } from './external-conversation-events'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { pluginChannelBotItems } from './plugin-channel-bot-items'
import type { ChannelWorkerCalls } from './plugin-channel-worker-calls'

type MountedChannel = { pluginKey: string }

type BridgeServices = Pick<
  PluginChannelBridgeHostServices,
  'answerPrompt' | 'watch' | 'unwatch' | 'leaveLines' | 'readLink'
> &
  ReturnType<typeof pluginChannelBotItems>

export type PluginChannelBridgeDeps = {
  runtime: OrcaRuntimeService
  calls: ChannelWorkerCalls
  /** The mounted channel the calling plugin owns, or a throw. */
  requireChannel: (pluginKey: string, source: string) => MountedChannel
  /** The Bots whose saved configuration runs one of this plugin's channels. */
  botsOf: (pluginKey: string) => readonly Bot[]
  items: () => BotItemsRemote
  lanes: (botId: string) => readonly Record<string, unknown>[]
}

/**
 * The 1.12 half of `channel.*`. A watch delivers a channel's conversations to the worker as
 * `channel.seamEvent`; a turn it sees end releases the leave line Orca keeps on the thread, so the
 * line posts in order rather than on a reconnect.
 */
export function pluginChannelBridgeServices(deps: PluginChannelBridgeDeps): {
  services: BridgeServices
  /** Stops a watch the channel no longer needs, as when its plugin is disabled. */
  stopWatching: (source: string) => void
} {
  const { runtime, calls } = deps
  const watched = new Map<string, { pluginKey: string; release: () => void }>()
  const progressBySource = new Map<string, 'status' | 'thinking'>()
  const stopWatching = (source: string): void => {
    watched.get(source)?.release()
    watched.delete(source)
    progressBySource.delete(source)
    runtime.getExternalConversationSeam?.()?.setSourceProgress(source, 'off')
  }
  const botRunsPlugin = (pluginKey: string, botId: string) =>
    deps.botsOf(pluginKey).some((bot) => bot.id === botId)

  const services: BridgeServices = {
    ...pluginChannelBotItems({
      runtime,
      items: deps.items,
      requirePlugin: (key) => {
        if (!deps.botsOf(key).length) {
          throw new Error('No configured channel Bot')
        }
      },
      lanes: deps.lanes,
      botRunsPlugin,
      itemRunsPlugin: (pluginKey, item) => botRunsPlugin(pluginKey, item.ownerBotId)
    }),
    async answerPrompt({ pluginKey, source, externalId, promptId, optionId, text }) {
      deps.requireChannel(pluginKey, source)
      const seam = runtime.getExternalConversationSeam?.()
      if (!seam) {
        throw new Error('connectors are off on this host')
      }
      const delivery = await seam.answer(
        runtimeConversationHost(runtime),
        { source, externalId },
        promptId,
        optionId === undefined ? { text: text ?? '' } : { optionId }
      )
      return {
        outcome: delivery.outcome === 'accepted' ? ('started' as const) : ('refused' as const),
        ...('reason' in delivery && delivery.reason ? { reason: delivery.reason } : {})
      }
    },
    async watch({ pluginKey, source, progress }) {
      deps.requireChannel(pluginKey, source)
      const requested = progress ?? 'off'
      if (
        watched.get(source)?.pluginKey === pluginKey &&
        (progressBySource.get(source) ?? 'off') === requested
      ) {
        return
      }
      const seam = runtime.getExternalConversationSeam?.()
      if (!seam) {
        throw new Error('connectors are off on this host')
      }
      stopWatching(source)
      if (requested === 'off') {
        progressBySource.delete(source)
      } else {
        progressBySource.set(source, requested)
      }
      seam.setSourceProgress(source, requested)
      let release: () => void
      try {
        release = seam.watch(
          runtimeConversationHost(runtime),
          (event: ConversationSnapshot | ConversationEvent) => {
            if (event.kind === 'snapshot') {
              return
            }
            if (event.conversation.source !== source) {
              return
            }
            // A turn end this channel saw is taken: the line Orca owes it posts now.
            if (event.kind === 'turn-ended') {
              installedLeaveLines()?.turnEndsTaken([
                { kind: 'turn-ended', conversation: event.conversation, turnId: event.turnId }
              ])
            }
            calls.notify(pluginKey, 'seamEvent', source, event)
          }
        )
      } catch (error) {
        progressBySource.delete(source)
        seam.setSourceProgress(source, 'off')
        throw error
      }
      watched.set(source, { pluginKey, release })
    },
    async unwatch({ pluginKey, source }) {
      deps.requireChannel(pluginKey, source)
      stopWatching(source)
    },
    async leaveLines({ pluginKey, source, externalId, kind, turnId }) {
      deps.requireChannel(pluginKey, source)
      installedLeaveLines()?.turnEndsTaken([
        { kind, conversation: { source, externalId }, turnId: turnId ?? null }
      ])
    },
    async readLink({ pluginKey, source, externalId }) {
      deps.requireChannel(pluginKey, source)
      const store = runtime.requireStore()
      const link = findLink(store, { source, externalId })?.link
      const mute = readThreadMute(store, { source, externalId })
      return {
        linked: link !== undefined,
        muted: mute !== null && mute !== 'not_bot' && mute.muted,
        ...(link ? { sessionId: link.sessionId } : {}),
        ...(link?.bot ? { botId: link.bot.botId } : {})
      }
    }
  }
  return { services, stopWatching }
}
