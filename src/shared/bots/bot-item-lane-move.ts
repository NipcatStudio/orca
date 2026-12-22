import { botItemHasLiveWake, isOpenBotItemStatus, type BotItem } from './items/bot-items'
import type { BotLaneView } from './bot-lanes'

export function canMoveBotItem(item: Pick<BotItem, 'status' | 'links'>): boolean {
  return isOpenBotItemStatus(item.status) && item.status !== 'working' && !botItemHasLiveWake(item)
}

export function matchesItemLane(
  item: Pick<BotItem, 'owner' | 'people'>,
  lane: BotLaneView
): boolean {
  const home = lane.homeOf
  return (
    lane.canMoveItems === true &&
    lane.botId === item.owner.botId &&
    lane.state === 'active' &&
    (home === 'owner'
      ? !item.people?.length
      : item.people?.length === 1 && item.people[0]?.accountId === home.accountId)
  )
}

export type LaneMoveDetails = {
  laneVersion: number
  emptyAtMove: boolean
  charterRevision: number
  fromName?: string
  fromVersion?: number
  toName?: string
}

/** Only the explicit opening of a never-used lane may advance a move receipt. */
export function currentLaneMove(
  data: Record<string, unknown>,
  lane: Pick<BotLaneView, 'id' | 'version' | 'currentChatId' | 'memberships' | 'charterRevision'>
): boolean {
  if (data.to !== lane.id) {
    return false
  }
  if (data.laneVersion === lane.version) {
    return true
  }
  const first = lane.memberships?.[0]
  return (
    data.emptyAtMove === true &&
    data.laneVersion === lane.version - 1 &&
    data.charterRevision === lane.charterRevision &&
    lane.memberships?.length === 1 &&
    first?.status === 'current' &&
    first.generation === 1 &&
    first.chatId === lane.currentChatId
  )
}
