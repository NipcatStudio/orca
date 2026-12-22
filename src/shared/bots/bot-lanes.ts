import type { BotHomeOf } from './bot-home-of'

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
  readonly activeWorkerCount?: number
  readonly openItemCount?: number
  readonly itemCounts?: BotLaneItemCounts
  readonly memberships?: readonly BotLaneChatMembership[]
} & BotLane

export type BotLaneStore = {
  lanes: BotLane[]
  memberships: BotLaneChatMembership[]
}

export type BotLaneEdit = Partial<
  Pick<BotLane, 'name' | 'purpose' | 'charter' | 'defaults' | 'externalSyncDefault'>
>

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
