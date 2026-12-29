import { createChatOrcaSessionIdResolver } from '../../../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import type { Bot } from '../../../../shared/bot-types'
import type {
  BotChatArchiveApplyOptions,
  BotChatArchiveUpdate,
  BotLane,
  BotLaneStore
} from '#shared/bots/bot-lanes'
import { persistBotLane } from './bot-lane-persistence'
import { applyBotChatArchivesToStore, emptyBotLanes, projectBotHomeLanes } from './bot-lane-state'
import { splitBotsByOlderBuildSupport } from '../../../../shared/bots/sharing/bot-older-build-support'
import {
  removeBotShares,
  splitBotShares,
  withStoredBotShares,
  type BotShareStore
} from '../../../../shared/bots/sharing/bot-share-store'
import {
  isImmutableBotSnapshot,
  markImmutableBotSnapshot,
  orderBotsBySavedOrder
} from '../../../../shared/bots/core/bot-lookup-index'
import type { StoreRuntimeState } from '../store-runtime-state'
import type { PrimaryStateWriteOperations } from '../profile-writing/primary-state-writes'
import type { WriteSchedulingOperations } from '../profile-writing/write-scheduling'
import { revokeAgentSessionPublicationFences } from '../../../runtime/agent-session/agent-session-publication-fence'
import type { BotOfferRows } from '../../../../shared/rpc-contract/bot-remote-offer-params'
import { isPlainRecord } from '../../../../shared/validation/plain-record'

type BotRuntime = Pick<StoreRuntimeState, 'state'>
type BotWrites = Pick<PrimaryStateWriteOperations, 'runDurableMutation'>

/** The profile domains a bot write changes. */
const BOT_SAVE_DOMAINS = [
  'bots',
  'botsNewerAgents',
  'botsUnreadable',
  'botOrder',
  'botShares',
  'botLanes',
  'botsPermissionDefaultMigrated'
] as const

type CachedBots = {
  bots: readonly Bot[] | undefined
  botsNewerAgents: readonly Bot[] | undefined
  botOrder: readonly string[] | undefined
  botShares: BotShareStore | undefined
  botsLength: number
  newerLength: number
  orderLength: number
  botsSnapshot: readonly Bot[]
  newerSnapshot: readonly Bot[]
  orderSnapshot: readonly string[]
  ordered: Bot[]
}

function snapshotOf<T>(items: readonly T[] | undefined): readonly T[] {
  if (!items) {
    return []
  }
  return isImmutableBotSnapshot(items) ? items : [...items]
}

function sameSnapshot<T>(
  source: readonly T[] | undefined,
  snapshot: readonly T[],
  expectedLength: number
): boolean {
  if (!source) {
    return expectedLength === 0
  }
  if (source.length !== expectedLength) {
    return false
  }
  if (isImmutableBotSnapshot(source)) {
    return true
  }
  return source.every((entry, index) => entry === snapshot[index])
}

export class BotPersistence {
  private cached: CachedBots | null = null

  constructor(
    private readonly runtime: BotRuntime,
    private readonly scheduling: WriteSchedulingOperations,
    private readonly writes?: BotWrites
  ) {}

  getBotLanes(): BotLaneStore {
    const before = this.runtime.state.botLanes ?? emptyBotLanes()
    const next = projectBotHomeLanes(
      before,
      this.getBots(),
      Date.now(),
      createChatOrcaSessionIdResolver()
    )
    if (next !== this.runtime.state.botLanes) {
      this.runtime.state.botLanes = next
      this.scheduling.scheduleSave(['botLanes'])
    }
    return structuredClone(next)
  }

  saveBotLane(lane: BotLane, expectedVersion: number | null): Promise<void> {
    if (!this.writes) {
      throw new Error('BotPersistence requires writes to persist bot lanes')
    }
    return persistBotLane(
      { runtime: this.runtime, writes: this.writes, scheduling: this.scheduling },
      lane,
      expectedVersion,
      {
        get: () => this.getBots(),
        set: (bots) => this.setBots(bots)
      }
    )
  }

  /** Archives or restores temp chats in memory and on disk, rolling back if the profile write fails. */
  async applyBotChatArchives(
    updates: readonly BotChatArchiveUpdate[],
    options?: BotChatArchiveApplyOptions
  ): Promise<void> {
    if (!this.writes) {
      throw new Error('BotPersistence requires writes to persist bot chat archives')
    }
    if (updates.length === 0) {
      return
    }
    await this.writes.runDurableMutation(() => {
      const accepted = options?.accept ? updates.filter(options.accept) : updates
      if (accepted.length === 0) {
        return { value: null, persist: false as const }
      }
      const previous = this.runtime.state.botLanes ?? emptyBotLanes()
      const next = applyBotChatArchivesToStore(previous, accepted)
      if (next === previous) {
        return { value: null, persist: false as const }
      }
      this.runtime.state.botLanes = next
      this.scheduling.scheduleSave(['botLanes'])
      return {
        value: null,
        rollback: () => {
          if (this.runtime.state.botLanes === next) {
            this.runtime.state.botLanes = previous
          }
        }
      }
    })
  }

  getBotOfferRow<K extends keyof BotOfferRows>(kind: K, key: string): BotOfferRows[K] | undefined {
    const state: Record<string, unknown> = this.runtime.state
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: each domain prefix is written with its corresponding BotOfferRows type.
    return state[`${kind}:${key}`] as BotOfferRows[K] | undefined
  }

  saveBotOfferRow<K extends keyof BotOfferRows>(kind: K, key: string, row?: BotOfferRows[K]): void {
    const { runtime, scheduling } = this
    const domain = `${kind}:${key}`
    const state: Record<string, unknown> = runtime.state
    if (row) {
      state[domain] = row
    } else {
      delete state[domain]
    }
    scheduling.scheduleSave([domain])
  }

  saveBotOfferDraft(draft: Bot | { botId: string }): void {
    const { runtime, scheduling } = this
    const drafts = { ...runtime.state.botOfferDrafts }
    if ('botId' in draft) {
      delete drafts[draft.botId]
    } else {
      drafts[draft.id] = draft
    }
    runtime.state.botOfferDrafts = drafts
    scheduling.scheduleSave(['botOfferDrafts'])
  }

  getBotsIncludingPending(): Bot[] {
    const bots = this.getBots()
    const drafts = this.runtime.state.botOfferDrafts
    return drafts ? bots.concat(Object.values(drafts)) : bots
  }

  getBots(): Bot[] {
    const { state } = this.runtime
    const { bots, botsNewerAgents, botOrder, botShares } = state
    const { cached } = this
    if (
      cached &&
      cached.bots === bots &&
      cached.botShares === botShares &&
      cached.botsNewerAgents === botsNewerAgents &&
      cached.botOrder === botOrder &&
      sameSnapshot(bots, cached.botsSnapshot, cached.botsLength) &&
      sameSnapshot(botsNewerAgents, cached.newerSnapshot, cached.newerLength) &&
      sameSnapshot(botOrder, cached.orderSnapshot, cached.orderLength)
    ) {
      return cached.ordered
    }
    const botsLength = bots?.length ?? 0
    const newerLength = botsNewerAgents?.length ?? 0
    const orderLength = botOrder?.length ?? 0
    let ordered: Bot[]
    if (newerLength === 0 && !botOrder) {
      ordered = bots ? (isImmutableBotSnapshot(bots) ? bots : [...bots]) : []
    } else {
      const all = [...(bots ?? []), ...(botsNewerAgents ?? [])]
      ordered = botOrder ? orderBotsBySavedOrder(all, botOrder) : all
    }
    // Records are saved without shares; each agent's come from the share store.
    if (botShares !== undefined) {
      ordered = ordered.map((bot) => withStoredBotShares(bot, botShares))
    }
    markImmutableBotSnapshot(ordered)
    this.cached = {
      bots,
      botsNewerAgents,
      botOrder,
      botShares,
      botsLength,
      newerLength,
      orderLength,
      botsSnapshot: snapshotOf(bots),
      newerSnapshot: snapshotOf(botsNewerAgents),
      orderSnapshot: snapshotOf(botOrder),
      ordered
    }
    return ordered
  }

  private setBots(bots: Bot[]): void {
    const { state } = this.runtime
    // The one place shares leave agent records: an older build saves records without fields it
    // doesn't know, and leaves the share store alone.
    const { records, store: botShares } = splitBotShares(bots, state.botShares)
    if (botShares !== undefined) {
      state.botShares = botShares
    } else {
      delete state.botShares
    }
    // What the next load reads back, never shares this save didn't keep.
    const ordered = markImmutableBotSnapshot(
      records.map((bot) => withStoredBotShares(bot, botShares))
    )
    const { readable, newer } = splitBotsByOlderBuildSupport(records)
    markImmutableBotSnapshot(readable)
    state.bots = readable
    if (newer.length > 0) {
      const botOrder = markImmutableBotSnapshot(bots.map((bot) => bot.id))
      markImmutableBotSnapshot(newer)
      state.botsNewerAgents = newer
      state.botOrder = botOrder
      this.cached = {
        bots: readable,
        botsNewerAgents: newer,
        botOrder,
        botShares,
        botsLength: readable.length,
        newerLength: newer.length,
        orderLength: botOrder.length,
        botsSnapshot: readable,
        newerSnapshot: newer,
        orderSnapshot: botOrder,
        ordered
      }
    } else {
      delete state.botsNewerAgents
      delete state.botOrder
      this.cached = {
        bots: readable,
        botsNewerAgents: undefined,
        botOrder: undefined,
        botShares,
        botsLength: readable.length,
        newerLength: 0,
        orderLength: 0,
        botsSnapshot: readable,
        newerSnapshot: [],
        orderSnapshot: [],
        ordered
      }
    }
  }

  /** Replaces each by id in place, or appends, in one write: the cloud's older hello takes the
   *  first bots in this order. */
  saveBot(...saved: Bot[]): void {
    revokeAgentSessionPublicationFences(saved.map((bot) => JSON.stringify(['bot', bot.id])))
    const { runtime, scheduling } = this
    const byId = new Map(saved.map((bot) => [bot.id, bot]))
    const added = new Map(byId)
    const bots = this.getBots().map((entry) => {
      added.delete(entry.id)
      return byId.get(entry.id) ?? entry
    })
    this.setBots(added.size > 0 ? [...bots, ...added.values()] : bots)
    runtime.state.botsPermissionDefaultMigrated = true
    runtime.state.botLanes = projectBotHomeLanes(
      runtime.state.botLanes ?? emptyBotLanes(),
      this.getBots(),
      Date.now(),
      createChatOrcaSessionIdResolver()
    )
    scheduling.scheduleSave(BOT_SAVE_DOMAINS)
  }

  removeBot(bot: Pick<Bot, 'id' | 'hostId'>): boolean {
    const { scheduling } = this
    const bots = this.getBots()
    const remaining = bots.filter((entry) => entry.id !== bot.id || entry.hostId !== bot.hostId)
    if (remaining.length === bots.length) {
      return false
    }
    revokeAgentSessionPublicationFences([JSON.stringify(['bot', bot.id])])
    const { state } = this.runtime
    if (Array.isArray(state.botsUnreadable)) {
      // A later build that can read the rejected copy must not resurrect a deleted bot.
      const kept = state.botsUnreadable.filter(
        (raw) => !(isPlainRecord(raw) && raw.id === bot.id && raw.hostId === bot.hostId)
      )
      if (kept.length > 0) {
        state.botsUnreadable = kept
      } else {
        delete state.botsUnreadable
      }
    }
    if (!remaining.some((entry) => entry.id === bot.id)) {
      const botShares = removeBotShares(state.botShares, bot.id)
      if (botShares === undefined) {
        delete state.botShares
      } else {
        state.botShares = botShares
      }
      if (state.botLanes) {
        const removed = new Set(
          state.botLanes.lanes.filter((lane) => lane.botId === bot.id).map((lane) => lane.id)
        )
        const archivedChats = state.botLanes.archivedChats?.filter(
          (entry) => entry.botId !== bot.id
        )
        if (
          removed.size > 0 ||
          (state.botLanes.archivedChats?.length ?? 0) !== (archivedChats?.length ?? 0)
        ) {
          const lanes = state.botLanes.lanes.filter((lane) => lane.botId !== bot.id)
          const memberships = state.botLanes.memberships.filter(
            (entry) => !removed.has(entry.laneId)
          )
          state.botLanes = {
            lanes,
            memberships,
            ...(archivedChats && archivedChats.length > 0 ? { archivedChats } : {})
          }
        }
      }
    }
    this.setBots(remaining)
    scheduling.scheduleSave(BOT_SAVE_DOMAINS)
    return true
  }
}
