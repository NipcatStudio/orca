// Nipcat fork: a worktree created from a manifest is removed through that manifest, never through the
// generic git path, so the removal cannot drift from what was created.
import { isWorktreePathMissing } from '../../../workspaces/removal/worktree-removal-safety'
import { SymmetricWorktreeRemovalPlanner } from '../../../worktree-creation/removal'
import { runUnderWorktreeDeleteLimit } from './worktree-delete-limit'
import { combineRemovalSignals } from './prunable-worktree-registration-removal'
import type { RemoveWorktreeOptions } from '../worktree-operation-options'
import type { RemoveWorktreeResult } from '../../../../shared/worktree/create-types'

/**
 * The removal a creator manifest authorizes, or null when this checkout was not manifest-created.
 * Throws when the manifest cannot authorize it: its native checkout is gone.
 */
export function creatorManifestRemoval(
  options: RemoveWorktreeOptions,
  worktreePath: string,
  force: boolean
): Promise<RemoveWorktreeResult> | null {
  const manifestId = options.creationManifestId
  if (!manifestId) {
    return null
  }
  if (options.wslDistro || options.forbidAnyMarker) {
    throw new Error('Creator removal requires its original native checkout')
  }
  return runUnderWorktreeDeleteLimit(() =>
    new SymmetricWorktreeRemovalPlanner().remove(
      manifestId,
      worktreePath,
      force,
      options.deleteBranch !== false,
      {
        ...options,
        signal: combineRemovalSignals(options.signal, options.checkoutDeleteSignal),
        beforeDelete: options.beforeCheckoutDelete
      }
    )
  )
}

export async function assertWindowsCheckoutMissing(worktreePath: string): Promise<void> {
  if (!(await isWorktreePathMissing(worktreePath))) {
    throw new Error(`Worktree path appeared during deletion: ${worktreePath}. Retry deletion.`)
  }
}
