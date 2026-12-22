import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { GitPushTarget } from '../../../../shared/worktree/types'
import type { RemoveWorktreeArgs } from '../ipc-context-schemas'
import type { WorktreeIpcContext } from '../worktree-ipc-context'
import { cleanupUnusedWorktreePushTargetRemote } from '../worktree-remote'
import type { LocalProjectWorktreeGitOptions } from '../../../workspaces/execution-host/project-runtime-git-options'
import { purgeRemovedLocalWorktree } from './registered-local-worktree-purge'
import { clearFailedWorktreeRemovalRecord } from '../../../workspaces/removal/worktree-removal-table'

export function createRegisteredLocalWorktreePurge(args: {
  context: WorktreeIpcContext
  args: RemoveWorktreeArgs
  repoPath: string
  repoId: string
  canonicalWorktreePath: string
  removalHostId: ExecutionHostId
  deleteBranch: boolean
  removedPushTarget: GitPushTarget | undefined
  localWorktreeGitOptions: LocalProjectWorktreeGitOptions
}) {
  const cleanupPushTarget = (): Promise<void> =>
    cleanupUnusedWorktreePushTargetRemote(
      args.repoPath,
      args.args.worktreeId,
      args.removedPushTarget,
      args.context.store,
      args.localWorktreeGitOptions
    )
  const purgeRemoved = (withStageSpans: boolean): Promise<void> => {
    clearFailedWorktreeRemovalRecord(args.args.worktreeId)
    return purgeRemovedLocalWorktree({
      context: args.context,
      args: args.args,
      repoId: args.repoId,
      canonicalWorktreePath: args.canonicalWorktreePath,
      removalHostId: args.removalHostId,
      deleteBranch: args.deleteBranch,
      cleanupPushTarget,
      withStageSpans
    })
  }
  return { purgeRemoved }
}
