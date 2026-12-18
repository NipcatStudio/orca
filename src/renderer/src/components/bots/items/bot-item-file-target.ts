import { readHostBots } from '@/lib/bot-catalog-snapshot'
import { useAppStore } from '@/store'
import { worktreeHostFoldsUnicodeSpellings } from '@/runtime/hosts/platform/worktree-host-folds-unicode-spellings'
import { selectFolderWorkspaces } from '@/store/workspaces/catalog/workspace-record-fields'
import { getRepoExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import {
  getRuntimeTargetHostId,
  runtimeTargetEnvironmentId
} from '@/runtime/rpc/targets/runtime-client-target'
import {
  mapTerminalFilePath,
  terminalLinkWslDistro
} from '@/components/terminal-pane/host-files/terminal-file-path-mapping'
import type { ConfinedFolder } from '@/components/terminal-pane/links/files/terminal-file-open-deps'
import { folderWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import { isPathInsideWorktree } from '../../../../../shared/terminal/links/terminal-links'
import { createNativeChatFileHref } from '../../../../../shared/native-chat/file-access/native-chat-href-routing'
import { resolveNativeChatFileLink } from '../../native-chat/links/actions/native-chat-file-link'
import type { BotItemFileContext } from './bot-item-file-open'

export function resolveBotItemFileTarget(path: string, context: BotItemFileContext) {
  const { worktreeId, worktreePath } = context.runtimeContext
  const { runtimeEnvironmentId } = context.fileLinkContext
  if (
    !path.trim() ||
    /[\0\r\n]/.test(path) ||
    (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) ||
    runtimeTargetEnvironmentId(context.runtimeContext.target) !== runtimeEnvironmentId
  ) {
    return null
  }
  const href = createNativeChatFileHref(path, 'literal')
  const link = resolveNativeChatFileLink(href, context.fileLinkContext)
  if (!link || link.isDirectoryHint) {
    return null
  }
  // Check containment after the terminal's drive mapping so /d/... cannot bypass a D:/... root.
  const abs = mapTerminalFilePath(
    link.absolutePath,
    worktreePath,
    terminalLinkWslDistro(undefined, runtimeEnvironmentId)
  )
  const target = { ...link, absolutePath: abs }
  if (
    isPathInsideWorktree(abs, worktreePath, {
      foldUnicode: worktreeHostFoldsUnicodeSpellings(worktreeId, worktreePath)
    })
  ) {
    return { target, confineTo: { worktreeId, worktreePath } as ConfinedFolder }
  }
  // A relative escape must never acquire the authority of an explicit absolute file.
  if (!/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(path) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)) {
    return null
  }
  const hostId = getRuntimeTargetHostId(context.runtimeContext.target)
  const botsByFolder = new Map(readHostBots(hostId).map((e) => [e.folderWorkspaceId, e]))
  const folder = selectFolderWorkspaces(useAppStore.getState()).find(
    (e) =>
      !e.connectionId &&
      getRepoExecutionHostId(e) === hostId &&
      botsByFolder.has(e.id) &&
      isPathInsideWorktree(abs, e.folderPath, {
        foldUnicode: worktreeHostFoldsUnicodeSpellings(folderWorkspaceKey(e.id), e.folderPath)
      })
  )
  if (folder) {
    return {
      target,
      confineTo: {
        worktreeId: folderWorkspaceKey(folder.id),
        worktreePath: folder.folderPath
      } as ConfinedFolder,
      siblingBot: botsByFolder.get(folder.id)
    }
  }
  // Unlisted paths and network shares outside bot folders get no new authority.
  return !/^[\\/]{2}/.test(path) &&
    context.itemLinks?.some((entry) => entry.kind === 'file' && entry.ref === path)
    ? { target, confineTo: undefined }
    : null
}
