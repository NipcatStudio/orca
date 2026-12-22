import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { windowsLongPathGitArgs } from '../../shared/git/compatibility/windows-long-path-git-args'
import {
  removeWindowsCheckout,
  usesNativeWindowsRemoval
} from '../git/worktrees/removal/windows-worktree-removal'
import { removeMissingWorktreeRegistration } from '../git/worktrees/removal/missing-worktree-registration-removal'
import { isWorktreePathMissing } from '../workspaces/removal/worktree-removal-safety'
import { bumpWorktreeScanGeneration } from '../git/worktrees/catalog/worktree-scan-cache'
import type { AcceptedCheckoutGuard } from '../workspaces/removal/worktree-removal-gitdir-identity'
import type { RemoveWorktreeOptions } from '../git/worktrees/worktree-operation-options'
import type { RepositoryCreationRecord } from './types'
import { gitRead } from './repository-state'

export async function removeManifestCheckout(
  row: RepositoryCreationRecord,
  force: boolean,
  identity: AcceptedCheckoutGuard,
  options: RemoveWorktreeOptions
): Promise<void> {
  await identity.verify()
  bumpWorktreeScanGeneration(row.sourcePath)
  try {
    if (usesNativeWindowsRemoval(row.targetPath, options)) {
      await removeWindowsCheckout(row.sourcePath, row.targetPath, force, {
        ...options,
        ...identity.markerOptions,
        checkoutDeleteSignal: options.signal,
        knownRemovedWorktree: {
          branch: `refs/heads/${row.branch}`,
          head: await gitRead(row.targetPath, ['rev-parse', 'HEAD'])
        }
      })
      if (!(await isWorktreePathMissing(row.targetPath))) {
        throw new Error('Manifest checkout reappeared during removal')
      }
      await removeMissingWorktreeRegistration(row.sourcePath, row.targetPath, { ...options, force })
    } else {
      await gitExecFileAsync(
        [
          ...windowsLongPathGitArgs(row.sourcePath),
          'worktree',
          'remove',
          ...(force ? ['--force'] : []),
          row.targetPath
        ],
        { ...options, cwd: row.sourcePath, timeout: 180_000 }
      )
    }
  } finally {
    bumpWorktreeScanGeneration(row.sourcePath)
  }
}
