import type { BotHomeOf } from './chats/bot-home-of'

export type BotLaneState = 'active' | 'archived'

export type BotLaneDefaults = {
  agent?: string
  model?: string
  effort?: string
  repoId?: string
  worktreeSelector?: string
}

export type BotLane = {
  id: string
  botId: string
  homeOf: BotHomeOf
  slug: string
  name: string
  purpose: string
  charter?: string
  charterRevision: number
  defaults?: BotLaneDefaults
  externalSyncDefault?: boolean
  currentChatId: string | null
  state: BotLaneState
  sortOrder: number
  version: number
  createdAt: number
  updatedAt: number
}

export type BotLaneChatMembership = {
  laneId: string
  chatId: string
  generation: number
  status: 'current' | 'retired'
  startedAt: number
  retiredAt?: number
}

export type BotLaneItemCounts = Partial<
  Record<'planned' | 'working' | 'waiting' | 'needs_you' | 'done' | 'canceled', number>
>

export type BotLaneView = {
  readonly canMoveItems?: boolean
  readonly currentSessionId: string | null
  readonly activeAgent?: string | null
  readonly activeModel?: string | null
  readonly matchesDefaults?: boolean
  readonly activeSessionBusy?: boolean
  readonly activeWorkerCount?: number
  readonly openItemCount?: number
  readonly itemCounts?: BotLaneItemCounts
  readonly memberships?: readonly BotLaneChatMembership[]
} & BotLane

export type BotLaneUpdateResult = BotLane & {
  readonly resetDeferredBusy?: boolean
}

/** A temp chat archived by Orca after its items closed; a later restore keeps the time that lifts it. */
export type BotChatArchive = {
  botId: string
  chatId: string
  archivedAt: number
  /** Set when restored manually or by new work; auto archive waits for a newer closed item. */
  restoredAt?: number
}

export type BotChatArchiveUpdate = {
  botId: string
  chatId: string
  /** Null removes the record. */
  archive: BotChatArchive | null
}

/** Rechecks candidate updates inside the durable persistence callback. */
export type BotChatArchiveApplyOptions = {
  accept?: (update: BotChatArchiveUpdate) => boolean
}

export type BotLaneStore = {
  lanes: BotLane[]
  memberships: BotLaneChatMembership[]
  /** Temp chats currently archived or manually restored (restored records wait for newer closed items). */
  archivedChats?: BotChatArchive[]
}

export type BotLaneEdit = Partial<
  Pick<BotLane, 'name' | 'purpose' | 'charter' | 'defaults' | 'externalSyncDefault'>
>

export function botLaneEffectiveDefaults(
  bot: { agent: string; launch?: { model?: string } | null },
  defaults?: BotLaneDefaults
): { agent: string; model: string | null } {
  const ownAgent = defaults?.agent?.trim()
  const agent = ownAgent || bot.agent
  const ownModel = defaults?.model?.trim()
  const inheritedModel = !ownAgent || ownAgent === bot.agent ? bot.launch?.model?.trim() : undefined
  return {
    agent,
    model: ownModel || inheritedModel || null
  }
}

export function botLaneMatchesDefaults(
  bot: { agent: string; launch?: { model?: string } | null },
  defaults: BotLaneDefaults | undefined,
  active: { agent?: string | null; model?: string | null }
): boolean {
  if (!active.agent) {
    return true
  }
  const expected = botLaneEffectiveDefaults(bot, defaults)
  if (active.agent !== expected.agent) {
    return false
  }
  if (expected.model && (active.model?.trim() || null) !== expected.model) {
    return false
  }
  return true
}

export function mergeBotLaneDefaults(
  prior: BotLaneDefaults | undefined,
  patch: BotLaneDefaults | undefined
): BotLaneDefaults | undefined {
  if (!patch) {
    return prior
  }
  const next: BotLaneDefaults = {}
  for (const key of ['agent', 'model', 'effort', 'repoId', 'worktreeSelector'] as const) {
    const raw = patch[key] !== undefined ? patch[key] : prior?.[key]
    const trimmed = raw?.trim()
    if (trimmed) {
      next[key] = trimmed
    }
  }
  return Object.keys(next).length > 0 ? next : undefined
}

export function botLaneCharter(lane: BotLane): string {
  return [
    `## Lane Charter (${lane.name} / ${lane.slug})`,
    lane.purpose,
    lane.charter,
    lane.defaults?.repoId ? `Default repository: ${lane.defaults.repoId}` : null,
    lane.defaults?.worktreeSelector ? `Default workspace: ${lane.defaults.worktreeSelector}` : null
  ]
    .filter(Boolean)
    .join('\n\n')
}
