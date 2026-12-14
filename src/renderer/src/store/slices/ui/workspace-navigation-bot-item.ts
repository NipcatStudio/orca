// One bot item open in the right sidebar's Activity panel, so Back from the chat it links to reopens
// it. The activator is injected: the Items panel owns the open-item request, which imports the store.
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'

export type WorktreeNavHistoryBotItemEntry = {
  kind: 'bot-item'
  botId: string
  hostId: ExecutionHostId
  itemUid: string
  /** The workspace the item was shown from, so Back restores its bot panel. */
  workspaceId?: string
}

export function botItemHistoryEntryKey(entry: WorktreeNavHistoryBotItemEntry): string {
  return `view:bot-item:${entry.hostId}:${entry.botId}:${entry.itemUid}`
}

type BotItemActivateFn = (entry: WorktreeNavHistoryBotItemEntry) => void

let botItemActivator: BotItemActivateFn | null = null

export function setWorktreeNavBotItemActivator(fn: BotItemActivateFn | null): void {
  botItemActivator = fn
}

/** False when nothing can open the panel; navigation then leaves the index where it was. */
export function activateBotItemHistoryEntry(entry: WorktreeNavHistoryBotItemEntry): boolean {
  if (!botItemActivator) {
    return false
  }
  botItemActivator(entry)
  return true
}
