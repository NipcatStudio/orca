// A Bot's locally hosted channels, as the plugin that serves them describes them: the catalog of
// channels this computer has, and one channel's status on one Bot. Nothing here names a channel.
import { useEffect, useSyncExternalStore } from 'react'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import type { Bot } from '../../../shared/bot-types'
import type { LocalChannelStatusSummary } from '../../../shared/connectors/local-channel-contract'
import type {
  BotChannelsInvokeParams,
  BotChannelsStatusParams
} from '../../../shared/rpc-contract/bots/bot-channel-params'
import { botHostTarget, botRefKey, type BotRef } from './bot-hosts'

/** One channel a plugin contributes, as `bots.channels.catalog` lists it. */
export type BotChannelCatalogEntry = {
  source: string
  displayName: string
  pluginKey?: string
  settingsPanelId?: string
  capabilities: {
    outbox: boolean
    leaveThread: boolean
    askerImages: boolean
    itemTopics: boolean
    nativeCardFormats?: readonly string[]
    readOnlyVerbs?: readonly string[]
  }
}

/** A channel's own settings action's answer: the plugin's shape, passed through. */
export type BotChannelsInvokeResult = { ok: true; result?: unknown }

export type BotChannelCatalogView =
  | { status: 'loading' }
  | { status: 'ready'; channels: readonly BotChannelCatalogEntry[] }
  | { status: 'failed'; error: string }

export type BotChannelStatusView =
  | { status: 'loading' }
  | { status: 'ready'; summary: LocalChannelStatusSummary | null }
  | { status: 'failed'; error: string }

const LOADING: BotChannelCatalogView = { status: 'loading' }
const LOADING_STATUS: BotChannelStatusView = { status: 'loading' }

const catalogs = new Map<string, BotChannelCatalogView>()
const catalogInFlight = new Map<string, Promise<BotChannelCatalogView>>()
const statuses = new Map<string, BotChannelStatusView>()
const statusInFlight = new Map<string, Promise<BotChannelStatusView>>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function botChannelCalls(hostId: BotRef['hostId']) {
  const target = botHostTarget(hostId)
  return {
    catalog: () =>
      callRuntimeRpc<{ channels: BotChannelCatalogEntry[] }>(target, 'bots.channels.catalog', {}),
    status: (params: BotChannelsStatusParams) =>
      callRuntimeRpc<LocalChannelStatusSummary | null>(target, 'bots.channels.status', params),
    invoke: (params: BotChannelsInvokeParams) =>
      callRuntimeRpc<BotChannelsInvokeResult>(target, 'bots.channels.invoke', params)
  }
}

export function refreshBotChannelCatalog(hostId: BotRef['hostId']): Promise<BotChannelCatalogView> {
  const existing = catalogInFlight.get(hostId)
  if (existing) {
    return existing
  }
  const task = botChannelCalls(hostId)
    .catalog()
    .then(
      (answer): BotChannelCatalogView => ({ status: 'ready', channels: answer.channels }),
      (error: unknown): BotChannelCatalogView => ({
        status: 'failed',
        error: error instanceof Error ? error.message : String(error)
      })
    )
    .then((next) => {
      catalogs.set(hostId, next)
      emit()
      return next
    })
    .finally(() => {
      if (catalogInFlight.get(hostId) === task) {
        catalogInFlight.delete(hostId)
      }
    })
  catalogInFlight.set(hostId, task)
  return task
}

function statusKey(bot: BotRef, source: string): string {
  return `${botRefKey(bot)}\u0000${source}`
}

export function refreshBotChannelStatus(
  bot: BotRef,
  source: string
): Promise<BotChannelStatusView> {
  const key = statusKey(bot, source)
  const existing = statusInFlight.get(key)
  if (existing) {
    return existing
  }
  const task = botChannelCalls(bot.hostId)
    .status({ botId: bot.id, source })
    .then(
      (summary): BotChannelStatusView => ({ status: 'ready', summary }),
      (error: unknown): BotChannelStatusView => ({
        status: 'failed',
        error: error instanceof Error ? error.message : String(error)
      })
    )
    .then((next) => {
      statuses.set(key, next)
      emit()
      return next
    })
    .finally(() => {
      if (statusInFlight.get(key) === task) {
        statusInFlight.delete(key)
      }
    })
  statusInFlight.set(key, task)
  return task
}

/** The channels this computer hosts that a plugin contributes; a built-in one keeps its own row. */
export function useBotChannelCatalog(bot: Bot | null): BotChannelCatalogView {
  const hostId = bot?.hostId
  const view = useSyncExternalStore(
    subscribe,
    () => (hostId ? (catalogs.get(hostId) ?? LOADING) : LOADING),
    () => LOADING
  )
  useEffect(() => {
    if (hostId) {
      void refreshBotChannelCatalog(hostId)
    }
  }, [hostId])
  return view
}

export function useBotChannelStatus(bot: Bot | null, source: string): BotChannelStatusView {
  const key = bot ? statusKey(bot, source) : null
  const hostId = bot?.hostId
  const botId = bot?.id
  const view = useSyncExternalStore(
    subscribe,
    () => (key ? (statuses.get(key) ?? LOADING_STATUS) : LOADING_STATUS),
    () => LOADING_STATUS
  )
  useEffect(() => {
    if (hostId && botId) {
      void refreshBotChannelStatus({ hostId, id: botId }, source)
    }
  }, [hostId, botId, source])
  return view
}
