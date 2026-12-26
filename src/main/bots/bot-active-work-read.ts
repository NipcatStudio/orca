// Reads a bot's live work for any of its turns: open items and the work record, cached for a few
// seconds per bot, since the work record checks each worker it lists.
import {
  BOT_ITEM_DAY_MS,
  BOT_ITEM_DEFAULT_STALE_DAYS,
  isBotItemStale,
  type BotItem
} from '../../shared/bots/bot-items'
import { botItemStaleDays } from '../../shared/bots/bot-item-groups'
import { BoundedMap } from '../../shared/collections/bounded-map'
import type { BotAgent } from '../../shared/bot-types'
import type { BotWorkerSummary } from '../../shared/bots/bot-work-list'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { type BotActiveWorkSection, botActiveWorkSection } from './bot-active-work'
import type { BotItemRecord } from './bot-items-schema'
import { type BotItemAccess, botItemListScope } from './bot-item-access'
import { botSessionLane } from './bot-session-instructions'

const FRESH_MS = 15_000
const MAX_CACHE_ENTRIES = 128
// Cursors are two numbers per scope; keep a wider bound so rotating scopes never starve Planned scans.
const MAX_PLANNED_CURSORS = 2048
/** Items in progress or waiting read, newest first; the block shows at most 12 rows anyway. */
const WORKING_READ = 12
/** Max Planned pages read per refresh while skipping open-work items; if hit, the next refresh resumes there. */
const PLANNED_SCAN_PAGES = 4
/** Needs you items are read whole, a page at a time, so the oldest ask is never the one cut. */
const PAGE = 100

type Listed = Pick<BotItemRecord, 'number' | 'lastActivityAt'> &
  Partial<Pick<BotItemRecord, 'snoozedUntil'>>
/** The turn the section is for: its agent quotes titles its own way, and is given its own CLI name. */
export type BotActiveWorkTurn = { agent?: BotAgent; cliCommand?: string; sessionId?: string }
type Shown = Parameters<typeof botActiveWorkSection>[0][number]

export type BotActiveWorkItemOptions = {
  order?: 'desc' | 'asc'
  activeAtMost?: number
  skipCounts?: boolean
}

export type BotActiveWorkReads<R extends Listed = BotItemRecord> = {
  items: (
    status: 'needs_you' | 'working' | 'waiting' | 'planned',
    limit: number,
    cursor?: { at: number; number: number },
    options?: BotActiveWorkItemOptions
  ) => Promise<{ items: R[]; counts: Partial<Record<BotItem['status'], number>> }>
  views: (items: readonly R[]) => Promise<Shown[]>
  workers: () => Promise<BotWorkerSummary[]>
  staleDays?: number | null
  turn?: BotActiveWorkTurn
}

type PlannedCursor = { at: number; number: number }
type Cached = {
  wallAt: number
  monoAt: number
  section: Promise<BotActiveWorkSection>
  explicitNow: boolean
}

const monotonicNow = (): number =>
  typeof performance !== 'undefined' ? performance.now() : Date.now()
const withinFresh = (now: number, at: number): boolean => now >= at && now - at < FRESH_MS
const isFresh = (entry: Cached, wallNow: number, monoNow: number): boolean =>
  withinFresh(wallNow, entry.wallAt) && (entry.explicitNow || withinFresh(monoNow, entry.monoAt))
const plannedAt = <R extends Listed>(i: R): number =>
  Math.max(i.lastActivityAt, i.snoozedUntil ?? i.lastActivityAt)
const sameCursor = (a: PlannedCursor | undefined, b: PlannedCursor): boolean =>
  a?.at === b.at && a.number === b.number

/** A reader of the section, which rejects on a failure so the turn keeps what it last had.
 *  Concurrent or slow reads for the same bot coalesce onto the single in-flight read so a
 *  turn-note timeout never stacks overlapping scans. */
export function createBotActiveWorkReader() {
  const cache = new Map<string, Cached>()
  const inFlight = new Map<string, Promise<BotActiveWorkSection>>()
  const plannedCursors = new BoundedMap<string, PlannedCursor>({ maxEntries: MAX_PLANNED_CURSORS })
  let expiryTimer: ReturnType<typeof setTimeout> | null = null

  const pruneAndCap = (wallNow: number, monoNow: number, explicitNow: boolean): void => {
    for (const [entryKey, entry] of cache) {
      if (entry.explicitNow === explicitNow && !isFresh(entry, wallNow, monoNow)) {
        cache.delete(entryKey)
      }
    }
    while (cache.size > MAX_CACHE_ENTRIES) {
      cache.delete(cache.keys().next().value!)
    }
  }

  const scheduleExpiry = (): void => {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer)
      expiryTimer = null
    }
    const nextExpireAt = Math.min(
      ...[...cache.values()].filter((e) => !e.explicitNow).map((e) => e.monoAt + FRESH_MS)
    )
    if (!Number.isFinite(nextExpireAt)) {
      return
    }
    expiryTimer = setTimeout(
      () => {
        expiryTimer = null
        pruneAndCap(Date.now(), monotonicNow(), false)
        scheduleExpiry()
      },
      Math.max(1, Math.min(FRESH_MS, nextExpireAt - monotonicNow()))
    )
    expiryTimer.unref?.()
  }

  return async <R extends Listed>(
    /** The bot and the scope its reads cover: one cache entry each. */
    key: string,
    reads: BotActiveWorkReads<R>,
    now?: number
  ): Promise<BotActiveWorkSection> => {
    const active = inFlight.get(key)
    if (active) {
      return active
    }
    const explicitNow = now !== undefined
    const startedAt = now ?? Date.now()
    const monoNow = monotonicNow()
    pruneAndCap(startedAt, monoNow, explicitNow)
    const hit = cache.get(key)
    if (hit && isFresh(hit, startedAt, monoNow)) {
      cache.delete(key)
      cache.set(key, hit)
      return hit.section
    }
    const resumePlannedCursor = plannedCursors.get(key)
    let nextPlannedCursor: PlannedCursor | undefined
    const section = (async () => {
      const needsYou: R[] = []
      let page = await reads.items('needs_you', PAGE)
      while (needsYou.push(...page.items) && page.items.length === PAGE) {
        const { lastActivityAt: at, number } = page.items.at(-1)!
        page = await reads.items('needs_you', PAGE, { at, number })
      }
      const staleDays =
        reads.staleDays === undefined ? BOT_ITEM_DEFAULT_STALE_DAYS : reads.staleDays
      const plannedCutoff = staleDays === null ? null : startedAt - staleDays * BOT_ITEM_DAY_MS
      const loadPlanned = (cursor?: PlannedCursor): ReturnType<BotActiveWorkReads<R>['items']> =>
        plannedCutoff === null
          ? Promise.resolve({ items: [], counts: {} })
          : reads.items('planned', WORKING_READ, cursor, {
              order: 'asc',
              activeAtMost: plannedCutoff,
              skipCounts: true
            })
      const [working, waiting, planned, workers] = await Promise.all([
        reads.items('working', WORKING_READ),
        reads.items('waiting', WORKING_READ),
        loadPlanned(resumePlannedCursor),
        reads.workers()
      ])
      // Filter before views() so non-stale or snoozed Planned rows never pay link/worker hydration.
      const plannedCandidates = (rows: readonly R[]): R[] =>
        plannedCutoff === null
          ? []
          : rows.filter(
              (item) =>
                item.lastActivityAt <= plannedCutoff &&
                (item.snoozedUntil == null || item.snoozedUntil <= plannedCutoff)
            )
      const seen = new Set<number>()
      const takeUnique = (rows: readonly R[]): R[] =>
        rows.filter((item) => !seen.has(item.number) && (seen.add(item.number), true))
      const toView = takeUnique([
        ...needsYou,
        ...working.items,
        ...waiting.items,
        ...plannedCandidates(planned.items)
      ])
      const nonPlannedViews: Shown[] = []
      const stalePlannedViews: Shown[] = []
      const collectViews = (views: readonly Shown[]): void => {
        for (const view of views) {
          if (view.status !== 'planned') {
            nonPlannedViews.push(view)
          } else if (isBotItemStale(view, staleDays, startedAt)) {
            stalePlannedViews.push(view)
          }
        }
      }
      if (toView.length > 0) {
        collectViews(await reads.views(toView))
      }
      let lastPage = planned.items
      let pages = 1
      let cursor = resumePlannedCursor
      const cursorOf = (item: R): PlannedCursor => ({
        at: plannedAt(item),
        number: item.number
      })
      const canScanMore = () =>
        plannedCutoff !== null &&
        lastPage.length === WORKING_READ &&
        stalePlannedViews.length < WORKING_READ
      while (canScanMore() && pages < PLANNED_SCAN_PAGES) {
        const nextCursor = cursorOf(lastPage.at(-1)!)
        if (sameCursor(cursor, nextCursor)) {
          break
        }
        cursor = nextCursor
        const next = await loadPlanned(cursor)
        pages += 1
        lastPage = next.items
        const candidates = takeUnique(plannedCandidates(next.items))
        if (candidates.length > 0) {
          collectViews(await reads.views(candidates))
        }
      }
      if (canScanMore()) {
        const nextCursor = cursorOf(lastPage.at(-1)!)
        if (!sameCursor(cursor, nextCursor)) {
          nextPlannedCursor = nextCursor
        }
      }
      const shownStalePlanned = stalePlannedViews.slice(0, WORKING_READ)
      const plannedTotal =
        planned.counts.planned ??
        working.counts.planned ??
        waiting.counts.planned ??
        page.counts.planned ??
        0
      return botActiveWorkSection([...nonPlannedViews, ...shownStalePlanned], workers, {
        // Items the reads left out still count toward "N more".
        unread:
          Math.max(0, (working.counts.working ?? 0) - working.items.length) +
          Math.max(0, (waiting.counts.waiting ?? 0) - waiting.items.length) +
          Math.max(0, (page.counts.needs_you ?? 0) - needsYou.length),
        unreadPlanned: Math.max(0, plannedTotal - shownStalePlanned.length),
        now: startedAt,
        staleDays,
        ...reads.turn
      })
    })()
    inFlight.set(key, section)
    const clearInFlight = (): void => {
      if (inFlight.get(key) === section) {
        inFlight.delete(key)
      }
    }
    // Cache settled reads separately from in-flight deduplication; a failed read leaves no cache entry.
    void section.then(() => {
      clearInFlight()
      if (nextPlannedCursor) {
        plannedCursors.set(key, nextPlannedCursor)
      } else {
        plannedCursors.delete(key)
      }
      const wallAt = explicitNow ? startedAt : Date.now()
      const monoAt = monotonicNow()
      cache.delete(key)
      cache.set(key, { wallAt, monoAt, section, explicitNow })
      pruneAndCap(wallAt, monoAt, explicitNow)
      if (!explicitNow && expiryTimer === null) {
        scheduleExpiry()
      }
    }, clearInFlight)
    return section
  }
}

const readers = new WeakMap<OrcaRuntimeService, ReturnType<typeof createBotActiveWorkReader>>()

/** What a turn's live work holds: whose items, whether the bot's workers too, and optional lane isolation. */
export type BotActiveWorkScope = {
  items: BotItemAccess
  workers: boolean
  laneId?: string
  laneChatIds?: readonly string[]
}

const scopeKey = ({ items, workers, laneId, laneChatIds }: BotActiveWorkScope): string =>
  JSON.stringify([
    items.kind === 'everyone' ? '*' : items.accounts,
    workers,
    laneId ?? null,
    ...(workers && laneId ? [[...(laneChatIds ?? [])].toSorted()] : [])
  ])

/** The runtime's reads for a turn of one of `botId`'s chats. */
export function readBotActiveWork(
  runtime: OrcaRuntimeService,
  botId: string,
  scope: BotActiveWorkScope,
  turn: BotActiveWorkTurn = {}
): Promise<BotActiveWorkSection> {
  const reader = readers.get(runtime) ?? createBotActiveWorkReader()
  readers.set(runtime, reader)
  const needLanes = (!scope.laneId && turn.sessionId) || (scope.laneId && !scope.laneChatIds)
  const lanes = needLanes ? runtime.requireStore?.()?.getBotLanes?.() : undefined
  const lane = !scope.laneId && turn.sessionId ? botSessionLane(lanes, turn.sessionId) : undefined
  const laneId = scope.laneId ?? (lane && lane.slug !== 'home' ? lane.id : undefined)
  const laneChatIds =
    scope.laneChatIds ??
    (laneId
      ? lanes?.memberships.filter((e) => e.laneId === laneId).map((e) => e.chatId)
      : undefined)
  const staleDays = botItemStaleDays(
    runtime.bots?.list().find((entry) => entry.id === botId)?.itemsStale
  )
  const key = `${botId}\n${scopeKey({ ...scope, laneId, laneChatIds })}\n${staleDays ?? 'never'}\n${turn.agent ?? ''}\n${turn.cliCommand ?? ''}`
  return reader(key, {
    items: (status, limit, cursor, options) =>
      runtime.botItems.store().list({
        botId,
        statuses: [status],
        ...botItemListScope(scope.items),
        ...(laneId ? { laneId } : {}),
        limit,
        cursor,
        ...options
      }),
    views: (items) => runtime.botItems.views(items),
    workers: async () =>
      !scope.workers
        ? []
        : runtime.botWork.listActive(botId, laneId ? new Set(laneChatIds ?? []) : undefined),
    staleDays,
    turn
  })
}
