import type { LocalGitExecOptions } from '../../git/refs/resolution/repo-default-base-ref'
import { gitExecFileAsync } from '../../git/command-runner/git-exec-file'
import { configureCreatedWorktreePushTargetWithExec } from '../../git/remotes/worktree-push-target-setup'
import { addSparseWorktree } from '../../git/worktrees/creation/worktree-sparse-add'
import { addWorktree } from '../../git/worktrees/creation/worktree-add'
import type { WorktreeCheckoutProgressListener } from '../../git/worktrees/creation/worktree-checkout-progress'
import type {
  AddWorktreeOptions,
  AddWorktreeResult,
  VerifiedWorktreeBase
} from '../../git/worktrees/worktree-operation-options'
import { resolveCreatedWorktree } from '../../ipc/worktrees/creation/created-worktree-reconciliation'
import { runOrcaWorktreeMutation } from '../catalog/orca-worktree-mutation-echo'
import type { RemoteTrackingBase } from '../../runtime/repositories/runtime-remote-fetch-controller'
import type { Repo } from '../../../shared/repository/repo-types'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import type { CreateWorktreeArgs } from '../../../shared/worktree/create-types'
import type { GitPushTarget, GitWorktreeInfo } from '../../../shared/worktree/types'
import type { WorktreeMeta } from '../../../shared/worktree/meta-types'
import { createWorktreeWithStrategy } from '../../worktree-creation/service'
import type { CreationProgressEvent } from '../../worktree-creation/types'
import {
  failedWorktreeCreationNeedsRetirement,
  retireGeneratedWorktreeName
} from '../removal/retirement/worktree-name-retirement'
import {
  consumePreparedWorktreeCreate,
  type PreparationRearmHolder
} from './preparation/worktree-create-preparation'
import type { WorktreeCreateTimingRecorder } from './worktree-create-timing'
import { exactNameLateCollision } from './worktree-create-exact-name'

export type LocalWorktreeCheckoutArgs = {
  repo: Repo
  store: Parameters<typeof retireGeneratedWorktreeName>[0]
  settings: Pick<
    GlobalSettings,
    'workspaceDir' | 'nestWorkspaces' | 'refreshLocalBaseRefOnWorktreeCreate'
  > &
    Partial<Pick<GlobalSettings, 'localBaseRefSuggestionDismissed'>>
  workspaceRoot: string
  /** Name resolution saw this path absent and claimed it. */
  worktreePath: string
  branchName: string
  branchIntent: CreateWorktreeArgs['branchIntent']
  checkoutExistingBranch: boolean
  baseBranch: string
  remoteTrackingBase: RemoteTrackingBase | null
  verifiedBase: VerifiedWorktreeBase | undefined
  sparseDirectories: string[]
  pushTarget: GitPushTarget | undefined
  generatedNameToRetire: string | undefined
  gitOptions: LocalGitExecOptions
  onCheckoutProgress: WorktreeCheckoutProgressListener | undefined
  onCreatorProgress?: (progress: CreationProgressEvent) => void
  signal?: AbortSignal
  allowPreparedCheckout: boolean
  pathExists: (path: string) => Promise<boolean>
  /** Only assigned here: its reset --hard must wait until the caller's whole create settles. */
  rearm: PreparationRearmHolder
  timing: WorktreeCreateTimingRecorder
}

export type LocalWorktreeCheckout = {
  addResult: AddWorktreeResult
  creationMetadata: Partial<WorktreeMeta>
  configuredPushTarget: GitPushTarget | undefined
  created: GitWorktreeInfo
  worktrees: readonly GitWorktreeInfo[]
  listingComplete: boolean
}

/** Add the Git worktree at the settled name and base, then resolve what Git registered. */
export async function addLocalWorktreeCheckout(
  args: LocalWorktreeCheckoutArgs
): Promise<LocalWorktreeCheckout> {
  const { repo, worktreePath, branchName, generatedNameToRetire, gitOptions, timing } = args
  const retireGeneratedName = async (): Promise<void> => {
    if (generatedNameToRetire) {
      await retireGeneratedWorktreeName(args.store, repo, args.settings, generatedNameToRetire)
    }
  }
  let addResult: AddWorktreeResult
  let creationMetadata: Partial<WorktreeMeta> = {}
  const branchPolicy = buildAddWorktreeOptions(args)
  try {
    // The mutation's trailing invalidation drops scans started before the new worktree appeared.
    addResult = await runOrcaWorktreeMutation(repo.id, () =>
      timing.time('git_worktree_add', async () => {
        const result = await createWorktreeWithStrategy({
          repo,
          targetPath: worktreePath,
          signal: args.signal,
          onProgress: args.onCreatorProgress,
          branch: branchName,
          baseRef: args.baseBranch,
          reuseExistingBranch: args.checkoutExistingBranch,
          branchPolicy,
          sparseDirectories: args.sparseDirectories,
          wslDistro: gitOptions.wslDistro,
          defaultCreate: () => runWorktreeAdd(args, branchPolicy)
        })
        creationMetadata = result.metadata
        return result.gitResult
      })
    )
  } catch (error) {
    if (failedWorktreeCreationNeedsRetirement(error)) {
      await retireGeneratedName()
    }
    throw args.branchIntent === 'create-exact'
      ? await exactNameLateCollision(error, {
          branchName,
          worktreePath,
          pathExists: args.pathExists
        })
      : error
  }
  // Retire the generated name before fallible metadata work can leave a real workspace name reusable.
  await retireGeneratedName()

  // Upstream assignment needs an existing remote; fork remotes materialize at first push/pull/fetch (#17828).
  const configuredPushTarget =
    args.pushTarget && !args.pushTarget.remoteUrl
      ? await configureCreatedWorktreePushTargetWithExec(
          (gitArgs, cwd) => gitExecFileAsync(gitArgs, { cwd, ...gitOptions }),
          worktreePath,
          branchName,
          args.pushTarget
        )
      : args.pushTarget
  const { created, worktrees, listingComplete } = await timing.time('list_created_worktree', () =>
    resolveCreatedWorktree(repo.path, worktreePath, branchName, gitOptions)
  )
  if (listingComplete) {
    timing.recordWorktreeCount(worktrees.length)
  }
  return {
    addResult,
    creationMetadata,
    configuredPushTarget,
    created,
    worktrees,
    listingComplete
  }
}

function buildAddWorktreeOptions(args: LocalWorktreeCheckoutArgs): AddWorktreeOptions {
  const refreshLocalBaseRef = args.settings.refreshLocalBaseRefOnWorktreeCreate
  const suggestLocalBaseRefUpdate =
    !refreshLocalBaseRef &&
    !args.settings.localBaseRefSuggestionDismissed &&
    Boolean(args.remoteTrackingBase)
  return {
    ...(args.remoteTrackingBase ? { remoteTrackingBase: args.remoteTrackingBase } : {}),
    ...(suggestLocalBaseRefUpdate ? { suggestLocalBaseRefUpdate } : {}),
    ...args.gitOptions,
    ...(args.onCheckoutProgress ? { onCheckoutProgress: args.onCheckoutProgress } : {}),
    pathProvenAbsent: true,
    ...(args.verifiedBase ? { verifiedBase: args.verifiedBase } : {}),
    ...(args.checkoutExistingBranch ? { checkoutExistingBranch: args.checkoutExistingBranch } : {}),
    ...(args.branchIntent === 'open-existing-v2' && !args.checkoutExistingBranch
      ? { trackRemoteBranch: true }
      : {})
  }
}

async function runWorktreeAdd(
  args: LocalWorktreeCheckoutArgs,
  addOptions: AddWorktreeOptions
): Promise<AddWorktreeResult> {
  const {
    repo,
    worktreePath,
    branchName,
    branchIntent,
    checkoutExistingBranch,
    baseBranch,
    sparseDirectories,
    timing
  } = args
  const refreshLocalBaseRef = args.settings.refreshLocalBaseRefOnWorktreeCreate
  const {
    pathProvenAbsent: _pathProvenAbsent,
    verifiedBase: _verifiedBase,
    checkoutExistingBranch: _checkoutExistingBranch,
    trackRemoteBranch: _trackRemoteBranch,
    ...preparedOptions
  } = addOptions
  const sparse = sparseDirectories.length > 0
  // Exact mode skips prepared checkouts so the final write is a non-forcing `worktree add -b`.
  if (
    args.allowPreparedCheckout &&
    !sparse &&
    !checkoutExistingBranch &&
    branchIntent !== 'open-existing-v2' &&
    branchIntent !== 'create-exact'
  ) {
    const prepared = await consumePreparedWorktreeCreate({
      repoPath: repo.path,
      workspaceRoot: args.workspaceRoot,
      worktreePath,
      branch: branchName,
      baseBranch,
      refreshLocalBaseRef,
      options: preparedOptions,
      timing
    })
    if (prepared.rearm) {
      args.rearm.fire = prepared.rearm
    }
    if (prepared.status === 'hit') {
      return prepared.result
    }
  } else {
    timing.recordPreparedCheckout({
      status: 'miss',
      reason: sparse ? 'sparse_checkout' : 'checkout_existing_branch'
    })
  }
  return sparse
    ? addSparseWorktree(
        repo.path,
        worktreePath,
        branchName,
        sparseDirectories,
        baseBranch,
        refreshLocalBaseRef,
        addOptions
      )
    : addWorktree(
        repo.path,
        worktreePath,
        branchName,
        baseBranch,
        refreshLocalBaseRef,
        false,
        addOptions
      )
}
