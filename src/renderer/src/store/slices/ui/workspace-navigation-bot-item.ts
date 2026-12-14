// One bot item open in the right sidebar's Activity panel, so Back from the chat it links to reopens
// it. The activator is injected: the Items panel owns the open-item request, which imports the store.
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { FolderWorkspace } from '../../../../../shared/folder-workspaces/folder-workspace-types'
import type { Worktree } from '../../../../../shared/worktree/types'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import {
  findIndexedFolderWorkspaceOwner,
  findIndexedWorktreeOwner,
  findIndexedWorktreeOwnerForHost
} from '../../../lib/workspace/ownership/worktree-runtime-owner-index'
import {
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '../../workspaces/catalog/workspace-record-fields'

export type WorktreeNavHistoryBotItemEntry = {
  kind: 'bot-item'
  botId: string
  hostId: ExecutionHostId
  itemUid: string
  /** The workspace the item was shown from, so Back restores its bot panel. */
  workspaceId?: string
  /** The selected host of that workspace, so a same-ID copy on another host is never chosen. */
  workspaceExecutionHostId?: ExecutionHostId | null
}

export type BotItemHistoryActivationContext = { historyIndex: number }

type WorkspaceCatalog = {
  folderWorkspaces: readonly FolderWorkspace[]
  worktreesByRepo: Record<string, readonly Worktree[]>
}

/** Whether a bot-item entry's saved workspace still exists on the host it was saved with. */
export function isBotItemHistoryEntryLive(
  entry: WorktreeNavHistoryBotItemEntry,
  state: WorkspaceCatalog
): boolean {
  const workspaceId = entry.workspaceId
  if (!workspaceId) {
    return true
  }
  const savedHost = entry.workspaceExecutionHostId ?? undefined
  const workspaceScope = parseWorkspaceKey(workspaceId)
  if (workspaceScope?.type === 'folder') {
    return (
      findIndexedFolderWorkspaceOwner(
        selectFolderWorkspaces(state),
        workspaceScope.folderWorkspaceId,
        savedHost
      ) !== null
    )
  }
  const worktrees = selectWorktreesByRepo(state)
  return savedHost
    ? findIndexedWorktreeOwnerForHost(worktrees, workspaceId, savedHost) !== null
    : findIndexedWorktreeOwner(worktrees, workspaceId) !== null
}

export function botItemHistoryEntryKey(entry: WorktreeNavHistoryBotItemEntry): string {
  const workspace = `${entry.workspaceId ?? ''}:${entry.workspaceExecutionHostId ?? ''}`
  return `view:bot-item:${entry.hostId}:${entry.botId}:${entry.itemUid}:${workspace}`
}

type BotItemActivateFn = (
  entry: WorktreeNavHistoryBotItemEntry,
  context: BotItemHistoryActivationContext
) => boolean

let botItemActivator: BotItemActivateFn | null = null

export function setWorktreeNavBotItemActivator(fn: BotItemActivateFn | null): void {
  botItemActivator = fn
}

/** False when the entry cannot reopen (no activator, missing workspace or host); navigation then keeps the index. */
export function activateBotItemHistoryEntry(
  entry: WorktreeNavHistoryBotItemEntry,
  context: BotItemHistoryActivationContext
): boolean {
  return botItemActivator ? botItemActivator(entry, context) : false
}
