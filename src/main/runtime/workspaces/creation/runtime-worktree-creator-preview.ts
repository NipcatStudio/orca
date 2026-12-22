import type { Repo } from '../../../../shared/repository/repo-types'
import type { RuntimeStore } from '../../construction/runtime-store-contract'
import { isFolderRepo } from '../../../../shared/repository/repo-kind'
import { getLocalProjectWorktreeGitOptions } from '../../../workspaces/execution-host/project-runtime-git-options'
import { resolveWorktreeCreateRoute } from '../../../workspaces/creation/worktree-create-execution-host-route'
import { sanitizeWorktreeName } from '../../../workspaces/paths/worktree-name-sanitization'
import {
  computeWorktreePath,
  computeWorkspaceRoot,
  ensurePathWithinWorkspace,
  getWorktreePathSettings
} from '../../../workspaces/paths/worktree-logic'
import { readDefaultBaseRefWithLocalGit } from '../../../git/refs/resolution/repo-default-base-ref'
import { resolveLocalGitUsername } from '../../../git/repositories/git-username'
import { resolveCreateBranchName } from '../../../workspaces/creation/worktree-create-branch'
import { createWorktreeWithStrategy } from '../../../worktree-creation/service'
import {
  openWorktreeCreatePathClaim,
  resolveCreatePathAlias,
  withProjectWorktreeCreate
} from '../../../workspaces/creation/worktree-create-in-flight'

export async function previewWorktreeCreator(
  repo: Repo,
  store: RuntimeStore,
  args: {
    name?: string
    baseBranch?: string
    branchNameOverride?: string
  }
) {
  if (
    isFolderRepo(repo) ||
    resolveWorktreeCreateRoute(repo).kind !== 'local' ||
    getLocalProjectWorktreeGitOptions(store, repo).wslDistro
  ) {
    throw new Error('Creator dry-run requires a native Git repository')
  }
  return withProjectWorktreeCreate(repo, async () => {
    const settings = store.getSettings()
    const name = sanitizeWorktreeName(args.name ?? '')
    const paths = getWorktreePathSettings(repo, settings)
    const targetPath = ensurePathWithinWorkspace(
      computeWorktreePath(name, repo.path, paths),
      computeWorkspaceRoot(repo.path, paths)
    )
    const claim = openWorktreeCreatePathClaim()
    if (!claim.claim(await resolveCreatePathAlias(targetPath))) {
      throw new Error('Creator target is already claimed')
    }
    try {
      const username =
        settings.branchPrefix === 'git-username' ? await resolveLocalGitUsername(repo.path) : ''
      const branch = await resolveCreateBranchName(
        repo.path,
        args.branchNameOverride,
        name,
        settings,
        username
      )
      const baseRef =
        args.baseBranch ??
        repo.worktreeBaseRef ??
        (await readDefaultBaseRefWithLocalGit({ cwd: repo.path }))
      if (!baseRef) {
        throw new Error('Could not resolve a creation base')
      }
      const result = await createWorktreeWithStrategy({
        repo,
        targetPath,
        branch,
        baseRef,
        dryRun: true,
        defaultCreate: async () => {
          throw new Error('Dry-run must not checkout')
        }
      })
      return { dryRun: true as const, plan: result.plan }
    } finally {
      claim.release()
    }
  })
}
