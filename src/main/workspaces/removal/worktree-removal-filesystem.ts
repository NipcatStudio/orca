import { getLocalWorktreePathAccess } from './local-worktree-filesystem'
import { isWorktreePathMissing } from './worktree-removal-safety'
import type { Repo } from '../../../shared/repository/repo-types'
import { findExistingWorktreeSymlinkPaths } from '../../git/worktrees/content-paths/worktree-symlink-detection'
import type { LocalProjectWorktreeGitOptions } from '../execution-host/project-runtime-git-options'
import { removeWorktreeLinkedPaths } from '../linked-paths/worktree-symlinks'
import { untrackedWorktreeLinks } from './registered-worktree-removal-reads'
import {
  isAcceptedMarkerStillPresent,
  type AcceptedCheckoutGuard
} from './worktree-removal-gitdir-identity'

export async function isAlreadyRemovedWorktreePath(
  worktreePath: string,
  localWorktreeGitOptions: { wslDistro?: string } = {}
): Promise<boolean> {
  const access = getLocalWorktreePathAccess(localWorktreeGitOptions, worktreePath)
  return isWorktreePathMissing(worktreePath, access.statPath)
}

/** Unlink shared links only while the exact accepted `.git` marker file still proves checkout ownership. */
export async function removeVerifiedWorktreeLinkedPaths(
  canonicalWorktreePath: string,
  linkedPaths: readonly string[],
  guard: AcceptedCheckoutGuard,
  markerMissing: boolean,
  localOptions: LocalProjectWorktreeGitOptions,
  removalRepo?: Repo
): Promise<void> {
  if (
    !markerMissing &&
    !guard.markerOptions.forbidAnyMarker &&
    linkedPaths.length > 0 &&
    (await isAcceptedMarkerStillPresent(canonicalWorktreePath, guard.gitdir, localOptions))
  ) {
    if (!removalRepo) {
      return removeWorktreeLinkedPaths(canonicalWorktreePath, linkedPaths)
    }
    const untracked = await untrackedWorktreeLinks(canonicalWorktreePath, linkedPaths, localOptions)
    if (
      untracked.length &&
      (await isAcceptedMarkerStillPresent(canonicalWorktreePath, guard.gitdir, localOptions))
    ) {
      const current = await findExistingWorktreeSymlinkPaths(canonicalWorktreePath, untracked, {
        ...localOptions,
        removalRepo
      })
      await removeWorktreeLinkedPaths(canonicalWorktreePath, current)
    }
  }
}
