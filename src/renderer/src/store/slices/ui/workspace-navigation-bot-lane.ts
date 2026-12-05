// One bot lane in the shared back/forward stack, keyed by (hostId, botId, laneId) so switching
// between lanes of the same bot sharing one workspace stays distinct and replays across resets.
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'

export type WorktreeNavHistoryBotLaneEntry = {
  kind: 'bot-lane'
  hostId: ExecutionHostId
  botId: string
  laneId: string
}

export function botLaneHistoryEntryKey(entry: WorktreeNavHistoryBotLaneEntry): string {
  return `view:bot-lane:${entry.hostId}:${entry.botId}:${entry.laneId}`
}

type BotLaneActivateFn = (entry: WorktreeNavHistoryBotLaneEntry) => void

let botLaneActivator: BotLaneActivateFn | null = null
const suppressedWorkspaces = new Map<string, number>()

export function setWorktreeNavBotLaneActivator(fn: BotLaneActivateFn | null): void {
  botLaneActivator = fn
}

/** False when nothing can open the lane; navigation then leaves the index where it was. */
export function activateBotLaneHistoryEntry(entry: WorktreeNavHistoryBotLaneEntry): boolean {
  if (!botLaneActivator) {
    return false
  }
  botLaneActivator(entry)
  return true
}

/** Suppresses bare workspace visit recording while `openBotLane` activates the bot's shared workspace. */
export function suppressWorktreeVisit(workspaceKey: string): () => void {
  suppressedWorkspaces.set(workspaceKey, (suppressedWorkspaces.get(workspaceKey) ?? 0) + 1)
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    const next = (suppressedWorkspaces.get(workspaceKey) ?? 0) - 1
    if (next <= 0) {
      suppressedWorkspaces.delete(workspaceKey)
    } else {
      suppressedWorkspaces.set(workspaceKey, next)
    }
  }
}

export function isWorktreeVisitSuppressed(workspaceKey: string): boolean {
  return (suppressedWorkspaces.get(workspaceKey) ?? 0) > 0
}
