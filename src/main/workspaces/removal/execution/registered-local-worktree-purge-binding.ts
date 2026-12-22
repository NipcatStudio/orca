import type { ExecutionHostId } from '#shared/execution-host/execution-host'
import type { WorktreeMeta } from '#shared/worktree/meta-types'
import { cleanupUnusedWorktreePushTargetRemote } from '../../../git/remotes/worktree-push-target-reconciliation'
import type { LocalProjectWorktreeGitOptions } from '../../execution-host/project-runtime-git-options'
import { clearFailedWorktreeRemovalRecord } from '../worktree-removal-table'
import { purgeRemovedLocalWorktree } from './registered-local-worktree-purge'
import type { RemoveWorktreeArgs, WorktreeRemovalContext } from './worktree-removal-request'

export function createRegisteredLocalWorktreePurge(args: {
  context: WorktreeRemovalContext
  args: RemoveWorktreeArgs
  repoPath: string
  repoId: string
  canonicalWorktreePath: string
  removalHostId: ExecutionHostId
  deleteBranch: boolean
  removedMeta: WorktreeMeta | undefined
  localWorktreeGitOptions: LocalProjectWorktreeGitOptions
}) {
  const cleanupPushTarget = (): Promise<void> =>
    cleanupUnusedWorktreePushTargetRemote(
      args.repoPath,
      args.args.worktreeId,
      args.removedMeta,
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
