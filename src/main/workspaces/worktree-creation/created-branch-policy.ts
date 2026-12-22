import type {
  AddWorktreeOptions,
  AddWorktreeResult
} from '../../git/worktrees/worktree-operation-options'
import {
  persistWorktreeCreationBase,
  trackSameNameRemoteBase,
  configurePushAutoSetupRemote
} from '../../git/worktrees/creation/worktree-add'

export async function applyCreatedBranchPolicy(input: {
  targetPath: string
  branch: string
  baseRef: string
  effectiveBase: string
  reuseExistingBranch?: boolean
  options: AddWorktreeOptions
}): Promise<AddWorktreeResult> {
  if (input.reuseExistingBranch) {
    return {}
  }
  await persistWorktreeCreationBase(
    input.targetPath,
    input.branch,
    input.effectiveBase,
    input.options
  )
  const tracked = await trackSameNameRemoteBase(
    input.targetPath,
    input.branch,
    input.baseRef,
    input.effectiveBase,
    input.options
  )
  await configurePushAutoSetupRemote(input.targetPath, input.options)
  return input.options.trackRemoteBranch && !tracked
    ? {
        upstreamWarning: `Could not set ${input.effectiveBase} as the upstream of "${input.branch}". Check the push destination before pushing.`
      }
    : {}
}
