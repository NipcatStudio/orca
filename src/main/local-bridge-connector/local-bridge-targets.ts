import type { Bot } from '../../shared/bot-types'
import {
  BOT_ITEM_OPEN_STATUSES,
  formatBotItemNumber,
  type BotItem,
  type BotItemEvent,
  type BotItemStatus
} from '../../shared/bots/bot-items'
import type { BotLaneView } from '../../shared/bots/bot-lanes'
import type { BridgeMachineInfo } from './local-bridge-tickets'

export type BridgeItemsProvider = {
  listItems: (input: {
    bot: Bot
    laneId?: string
    statuses?: readonly BotItemStatus[]
    limit?: number
  }) => Promise<{ items: BotItem[]; total: number; counts: Record<string, number> }>
  getItem: (input: {
    bot: Bot
    selector: string
    eventsLimit?: number
  }) => Promise<{ item: BotItem; events: BotItemEvent[] } | null>
}

export type BridgeLanesProvider = (bot: Bot) => Promise<readonly BotLaneView[]>

export function resolveBridgeLane(
  lanes: readonly BotLaneView[],
  selector?: string
): { lane?: BotLaneView; error?: string } {
  const wanted = selector?.trim()
  if (!wanted) {
    return {}
  }
  const lowered = wanted.toLowerCase()
  const active = lanes.filter((entry) => entry.state === 'active')
  const matchIn = (pool: readonly BotLaneView[]) =>
    pool.find((entry) => entry.id === wanted) ??
    pool.find((entry) => entry.slug.toLowerCase() === lowered) ??
    pool.find((entry) => entry.name.toLowerCase() === lowered)
  const activeMatch = matchIn(active)
  if (activeMatch) {
    return { lane: activeMatch }
  }
  const archivedMatch = matchIn(lanes)
  if (archivedMatch) {
    return { error: `lane_archived:${archivedMatch.slug}` }
  }
  return { error: `lane_not_found:${wanted}` }
}

export function parseBridgeItemNumber(selector: string): number | null {
  const trimmed = selector.trim()
  const match = /^#?([1-9]\d*)$/.exec(trimmed)
  return match ? Number(match[1]) : null
}

export function summarizeBridgeLane(lane: BotLaneView): Record<string, unknown> {
  return {
    id: lane.id,
    slug: lane.slug,
    name: lane.name,
    purpose: lane.purpose,
    state: lane.state,
    current_session_id: lane.currentSessionId,
    active_worker_count: lane.activeWorkerCount ?? 0,
    open_item_count: lane.openItemCount ?? 0,
    ...(lane.itemCounts ? { item_counts: lane.itemCounts } : {})
  }
}

export function summarizeBridgeItem(item: BotItem): Record<string, unknown> {
  return {
    uid: item.uid,
    number: item.number,
    ref: formatBotItemNumber(item.number),
    title: item.title,
    status: item.status,
    bot_id: item.owner.botId,
    bot_name: item.owner.name,
    lane: item.lane
      ? {
          id: item.lane.id,
          slug: item.lane.slug,
          name: item.lane.name,
          state: item.lane.state
        }
      : null,
    assignee: item.assignee ?? { kind: 'bot', botId: item.owner.botId, name: item.owner.name },
    ...(item.question ? { question: item.question.gist ?? item.question.text } : {}),
    ...(item.wait ? { wait: item.wait.text } : {}),
    updated_at: item.updatedAt
  }
}

export function formatDetailedBridgeItem(
  item: BotItem,
  events: readonly BotItemEvent[]
): Record<string, unknown> {
  return {
    ...summarizeBridgeItem(item),
    description: item.description,
    done_means: item.doneMeans,
    close_note: item.closeNote,
    chat: item.chat,
    links: item.links.map((link) => {
      if (link.kind === 'dispatch') {
        return {
          kind: link.kind,
          ref: link.latest ?? link.ref,
          title: link.title,
          state: link.state,
          agent: link.agent ?? null,
          report: link.report
        }
      }
      if (link.kind === 'pr') {
        return { kind: link.kind, ref: link.ref, pr: link.pr }
      }
      return link
    }),
    recent_events: events.slice(-10).map((event) => ({
      id: event.id,
      kind: event.kind,
      actor: event.actor,
      at: event.at,
      ...(typeof event.data.text === 'string' ? { text: event.data.text } : {}),
      ...(typeof event.data.status === 'string' ? { status: event.data.status } : {})
    }))
  }
}

export function normalizeBridgeItemStatuses(
  raw?: readonly string[]
): readonly BotItemStatus[] {
  if (!raw || raw.length === 0) {
    return BOT_ITEM_OPEN_STATUSES
  }
  const valid = new Set<BotItemStatus>([
    'planned',
    'working',
    'waiting',
    'needs_you',
    'done',
    'canceled'
  ])
  const filtered = raw
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry): entry is BotItemStatus => valid.has(entry as BotItemStatus))
  return filtered.length > 0 ? filtered : BOT_ITEM_OPEN_STATUSES
}

export function formatTargetedPrompt(input: {
  source: 'bridge' | 'gemini_web'
  machine?: BridgeMachineInfo
  bot: Bot
  lane?: BotLaneView
  item?: BotItem
  prompt: string
}): string {
  const parts: string[] = [input.source === 'gemini_web' ? 'Gemini Web' : 'MCP Bridge']
  if (input.machine?.name) {
    parts.push(`Machine: ${input.machine.name} (${input.machine.platform})`)
  }
  parts.push(`Bot: ${input.bot.name}`)
  if (input.lane) {
    parts.push(`Lane: ${input.lane.name} (${input.lane.slug})`)
  }
  if (input.item) {
    parts.push(
      `Item: ${formatBotItemNumber(input.item.number)} ${input.item.title} [${input.item.status}]`
    )
  }
  if (!input.lane && !input.item && !input.machine) {
    return input.prompt
  }
  return `[${parts.join(' | ')}]\n\n${input.prompt}`
}
