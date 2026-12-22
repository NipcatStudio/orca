import {
  getErrorCode,
  type AddWorktreeOptions,
  type AddWorktreeResult
} from '../git/worktrees/worktree-operation-options'
import { WindowsRefsCowWorktreeCreationStrategy } from './windows-refs-cow-strategy'
import { probeRefsVolume, requireRefsVolume } from './refs-cow-helper'
import { rollbackRefsCow } from './refs-cow-rollback'
import { randomUUID } from 'node:crypto'
import { resolveWorktreeAddBaseRef } from '../../shared/worktree/base-refs/base-ref'
import { resolveWorktreeBaseCommitOid } from '../git/worktrees/creation/worktree-base-ref-probe'
import { applyCreatedBranchPolicy } from './created-branch-policy'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseOrcaYaml } from '../../shared/workspace-setup/orca-yaml'
import { getLocalWorktreePathAccess } from '../workspaces/removal/local-worktree-filesystem'
import type { Repo } from '../../shared/repository/repo-types'
import type { WorktreeMeta } from '../../shared/worktree/meta-types'
import {
  assertCreatorExecutionHost,
  resolveWorktreeCreator,
  WorktreeCreatorError
} from './creator-selection'
import { CustomWorktreeCreationStrategy } from './custom-strategy'
import { GitCheckoutWorktreeCreationStrategy } from './git-checkout-strategy'
import { assertNoIndexLocks, withRepositoryCreationLocks } from './lock'
import { WorktreeManifestStore } from './manifest'
import {
  assertSeparatePaths,
  assertSourcesUnchanged,
  canonicalPath,
  captureSourceRepositories,
  captureRepositoryRegistrations,
  gitRead
} from './repository-state'
import { verifyCreatedWorktree, verifyDryRunReceipt } from './verify'
import type { CreationProgressEvent, WorktreeCreationManifest, WorktreeCreationPlan } from './types'

export type CreateWithStrategyInput = {
  repo: Pick<Repo, 'path' | 'worktreeCreator'>
  targetPath: string
  branch: string
  baseRef: string
  reuseExistingBranch?: boolean
  branchPolicy?: AddWorktreeOptions
  dryRun?: boolean
  wslDistro?: string
  sparseDirectories?: string[]
  signal?: AbortSignal
  manifestDirectory?: string
  onProgress?: (event: CreationProgressEvent) => void
  defaultCreate: () => Promise<AddWorktreeResult | undefined>
}

async function assertTargetAbsent(path: string): Promise<void> {
  try {
    await lstat(path)
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return
    }
    throw error
  }
  throw new Error(`Creator target already exists: ${path}`)
}

export async function createWorktreeWithStrategy(input: CreateWithStrategyInput): Promise<{
  gitResult: AddWorktreeResult
  metadata: Partial<WorktreeMeta>
  plan?: WorktreeCreationPlan
}> {
  // WSL retains its existing execution owner; host-native creators cannot run there.
  if (input.wslDistro) {
    const access = getLocalWorktreePathAccess({ wslDistro: input.wslDistro })
    const yamlPath = join(input.repo.path, 'orca.yaml')
    let yaml: ReturnType<typeof parseOrcaYaml> = null
    try {
      await access.statPath(yamlPath)
      const text = await access.readPath(yamlPath)
      if (typeof text !== 'string') {
        throw new Error('Could not read creator configuration')
      }
      yaml = parseOrcaYaml(text)
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') {
        throw error
      }
    }
    assertCreatorExecutionHost(input.repo.worktreeCreator, yaml?.worktree?.creator)
    if (input.dryRun) {
      throw new WorktreeCreatorError('creator_host_unsupported', 'WSL dry-run is not supported')
    }
    return { gitResult: (await input.defaultCreate()) ?? {}, metadata: {} }
  }
  const config = await resolveWorktreeCreator(input.repo.path, input.repo.worktreeCreator)
  let useRefs = input.repo.worktreeCreator?.mode === 'windows-refs-cow'
  if (useRefs && process.platform !== 'win32') {
    throw new WorktreeCreatorError('creator_host_unsupported', 'ReFS CoW requires native Windows')
  }
  if (
    !config &&
    (useRefs || (input.repo.worktreeCreator?.mode === 'auto' && process.platform === 'win32'))
  ) {
    const probe = await probeRefsVolume(input.repo.path, input.targetPath, input.signal)
    if (useRefs || probe.isRefs) {
      requireRefsVolume(probe)
      useRefs = true
    }
  }
  if (!config && !useRefs && !input.dryRun) {
    const strategy = new GitCheckoutWorktreeCreationStrategy(input.defaultCreate)
    const sources = await captureSourceRepositories(input.repo.path, true)
    return withRepositoryCreationLocks(
      sources.map((source) => source.commonDir),
      async () => {
        await assertNoIndexLocks(sources)
        input.signal?.throwIfAborted()
        const receipt = await strategy.create()
        return { gitResult: receipt.gitResult, metadata: {} }
      }
    )
  }
  if ((config || useRefs) && input.sparseDirectories?.length) {
    throw new Error('Custom and ReFS creators do not support sparse checkout')
  }
  await assertSeparatePaths(input.repo.path, input.targetPath)
  await assertTargetAbsent(input.targetPath)
  const discovered = await captureSourceRepositories(input.repo.path)
  return withRepositoryCreationLocks(
    discovered.map((source) => source.commonDir),
    async () => {
      await assertSourcesUnchanged(discovered)
      await assertNoIndexLocks(discovered)
      await assertTargetAbsent(input.targetPath)
      await gitRead(input.repo.path, ['check-ref-format', `refs/heads/${input.branch}`])
      for (const source of discovered) {
        const refs = (
          await gitRead(source.sourcePath, ['for-each-ref', '--format=%(refname)', 'refs/heads/'])
        ).split('\n')
        if (
          refs.includes(`refs/heads/${input.branch}`) &&
          !(source.relativePath === '' && input.reuseExistingBranch)
        ) {
          throw new Error(`Creator branch already exists: ${source.sourcePath}`)
        }
      }
      const effectiveBase = await resolveWorktreeAddBaseRef(
        input.baseRef,
        async (ref) => (await resolveWorktreeBaseCommitOid(input.repo.path, ref)) !== null
      )
      if (input.branchPolicy?.trackRemoteBranch && !effectiveBase.startsWith('refs/remotes/')) {
        throw new Error(
          'Reuse branch requires a remote-tracking ref when the local branch is missing.'
        )
      }
      const plan: WorktreeCreationPlan = {
        operationId: randomUUID(),
        strategy: config ? 'custom' : useRefs ? 'windows-refs-cow' : 'default',
        sourcePath: await canonicalPath(input.repo.path),
        targetPath: await canonicalPath(input.targetPath),
        branch: input.branch,
        baseRef: effectiveBase,
        baseOid: await gitRead(input.repo.path, [
          'rev-parse',
          '--verify',
          `${effectiveBase}^{commit}`
        ]),
        reuseExistingBranch: input.reuseExistingBranch ?? false,
        materializationMode: config?.materializationMode ?? 'checkout-base',
        dryRun: input.dryRun ?? false,
        sources: discovered
      }
      if (!config && !useRefs) {
        return { gitResult: {}, metadata: {}, plan }
      }
      const registrations = plan.dryRun
        ? await captureRepositoryRegistrations(discovered)
        : undefined
      const manifests = new WorktreeManifestStore(input.manifestDirectory)
      const manifest: WorktreeCreationManifest = {
        protocolVersion: 1,
        operationId: plan.operationId,
        strategy: plan.strategy,
        materializationMode: plan.materializationMode,
        sourcePath: plan.sourcePath,
        targetPath: plan.targetPath,
        state: 'creating',
        repositories: [],
        plannedSources: discovered
      }
      if (!input.dryRun) {
        await manifests.write(manifest)
      }
      try {
        const strategy = useRefs
          ? new WindowsRefsCowWorktreeCreationStrategy(async (rows) => {
              manifest.repositories = rows
              await manifests.write(manifest)
            })
          : new CustomWorktreeCreationStrategy(config!)
        const receipt = await strategy.create(plan, {
          signal: input.signal,
          requestDirectory: await manifests.root(),
          onProgress: input.onProgress
        })
        if (plan.dryRun) {
          await verifyDryRunReceipt(plan, receipt)
          await assertTargetAbsent(plan.targetPath)
          await assertSourcesUnchanged(discovered)
          if (
            JSON.stringify(registrations) !==
            JSON.stringify(await captureRepositoryRegistrations(discovered))
          ) {
            throw new Error('Creator dry-run changed repository refs, registrations or config')
          }
          return { gitResult: {}, metadata: {}, plan }
        }
        manifest.repositories = await verifyCreatedWorktree(plan, receipt)
        manifest.state = 'verified'
        await manifests.write(manifest)
        return {
          gitResult: input.branchPolicy
            ? await applyCreatedBranchPolicy({
                ...input,
                effectiveBase,
                options: input.branchPolicy
              })
            : {},
          plan,
          metadata: {
            creationStrategy: plan.strategy,
            creationOperationId: plan.operationId,
            creationManifestId: plan.operationId,
            creationMaterializationMode: plan.materializationMode
          }
        }
      } catch (error) {
        let sourceError: unknown
        try {
          await assertSourcesUnchanged(discovered)
        } catch (changed) {
          sourceError = changed
        }
        if (useRefs && !plan.dryRun && manifest.repositories.length && !sourceError) {
          try {
            await rollbackRefsCow(plan, manifest.repositories, async (rows) => {
              manifest.repositories = [...rows]
              await manifests.write(manifest)
            })
          } catch (rollbackError) {
            manifest.error = String(rollbackError)
          }
        }
        manifest.state = 'failed'
        manifest.error = [String(sourceError ?? error), manifest.error].filter(Boolean).join('; ')
        if (!plan.dryRun) {
          await manifests.write(manifest)
        }
        // An untrusted process may leave unreported resources; preserve them for inspection.
        throw new WorktreeCreatorError(
          useRefs && error instanceof WorktreeCreatorError ? error.code : 'creator_failed',
          `${manifest.error}; inspect residual resources at ${plan.targetPath}`,
          {
            operationId: plan.operationId,
            manifestId: plan.dryRun ? undefined : plan.operationId,
            targetPath: plan.targetPath,
            repositories: manifest.repositories,
            plannedSources: discovered.map((source) => source.sourcePath),
            cause: error instanceof WorktreeCreatorError ? error.details : undefined
          }
        )
      }
    }
  )
}
