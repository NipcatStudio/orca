import { captureAcceptedCheckoutGuard } from '../removal/worktree-removal-gitdir-identity'
import { removeManifestCheckout } from './manifest-checkout-removal'
import {
  getErrorCode,
  type RemoveWorktreeOptions
} from '../../git/worktrees/worktree-operation-options'
import { registerCreatorManifestRemover } from '../../git/worktrees/removal/worktree-removal-creator'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { gitExecFileAsync } from '../../git/command-runner/git-exec-file'
import type { RemoveWorktreeResult } from '#shared/worktree/create-types'
import { assertNoIndexLocks, withRepositoryCreationLocks } from './lock'
import { WorktreeManifestStore } from './manifest'
import {
  assertSeparatePaths,
  canonicalPath,
  containsPath,
  gitRead,
  samePath
} from './repository-state'
import type { RepositoryCreationRecord, WorktreeCreationManifest } from './types'

export class SymmetricWorktreeRemovalPlanner {
  constructor(private readonly manifests = new WorktreeManifestStore()) {}

  private async inspect(
    manifest: WorktreeCreationManifest,
    targetPath: string,
    force: boolean
  ): Promise<RepositoryCreationRecord[]> {
    if (manifest.state !== 'verified' && manifest.state !== 'removing') {
      throw new Error('Unverified creation manifest cannot authorize removal')
    }
    if (!samePath(await canonicalPath(targetPath), manifest.targetPath)) {
      throw new Error('Removal manifest target mismatch')
    }
    await assertSeparatePaths(manifest.sourcePath, targetPath)
    const rows = manifest.repositories
    if (
      !rows.length ||
      rows.length !== manifest.plannedSources.length ||
      rows[0].relativePath !== '' ||
      new Set(rows.map((row) => row.relativePath)).size !== rows.length
    ) {
      throw new Error('Invalid removal repository tree')
    }
    await assertNoUnknownRepositories(targetPath, rows)
    for (const row of rows) {
      const target = resolve(targetPath, row.relativePath)
      if (
        !containsPath(targetPath, target) ||
        !samePath(target, row.targetPath) ||
        !samePath(await canonicalPath(target), target) ||
        !samePath(resolve(manifest.sourcePath, row.relativePath), row.sourcePath)
      ) {
        throw new Error('Removal repository escapes the manifest')
      }
      await assertSeparatePaths(row.sourcePath, row.targetPath)
      const source = manifest.plannedSources.find(
        (source) => source.relativePath === row.relativePath
      )
      if (
        !source ||
        !samePath(source.sourcePath, row.sourcePath) ||
        !samePath(source.commonDir, row.commonDir) ||
        !samePath(dirname(row.gitDir), join(row.commonDir, 'worktrees'))
      ) {
        throw new Error('Removal source identity changed')
      }
      await gitRead(row.sourcePath, ['check-ref-format', `refs/heads/${row.branch}`])
      if (manifest.removedRepositories?.includes(row.relativePath)) {
        if ((await exists(row.targetPath)) || (await exists(row.gitDir))) {
          throw new Error('Removed repository reappeared; refusing cleanup')
        }
        continue
      }
      await assertNoIndexLocks([{ sourcePath: row.sourcePath }, { sourcePath: row.targetPath }])
      if (!(await lstat(join(target, '.git'))).isFile()) {
        throw new Error('Removal target is not a linked worktree')
      }
      const gitDir = await canonicalPath(await gitRead(target, ['rev-parse', '--absolute-git-dir']))
      const commonDir = await canonicalPath(
        resolve(target, await gitRead(target, ['rev-parse', '--git-common-dir']))
      )
      const sourceCommon = await canonicalPath(
        resolve(row.sourcePath, await gitRead(row.sourcePath, ['rev-parse', '--git-common-dir']))
      )
      if (
        !samePath(gitDir, row.gitDir) ||
        !samePath(commonDir, row.commonDir) ||
        !samePath(sourceCommon, commonDir) ||
        samePath(gitDir, commonDir)
      ) {
        throw new Error('Removal gitdir identity changed')
      }
      const backlink = await readFile(join(gitDir, 'gitdir'), 'utf8')
      if (!samePath(backlink.trim(), join(target, '.git'))) {
        throw new Error('Removal gitdir backlink changed')
      }
      try {
        await lstat(join(gitDir, 'locked'))
        throw new Error('Worktree is locked')
      } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
          throw error
        }
      }
      if (
        !force &&
        (await gitRead(target, [
          'status',
          '--porcelain',
          '--untracked-files=all',
          '--ignore-submodules=none'
        ]))
      ) {
        throw new Error(`Worktree has uncommitted or untracked changes: ${target}`)
      }
      const branch = await gitRead(target, ['symbolic-ref', '--short', 'HEAD'])
      if (branch !== row.branch) {
        throw new Error('Removal branch identity changed')
      }
    }
    return [...rows].sort(
      (a, b) =>
        b.relativePath.split(/[\\/]/).length - a.relativePath.split(/[\\/]/).length ||
        b.relativePath.length - a.relativePath.length
    )
  }

  async preflight(id: string, targetPath: string, force = false): Promise<void> {
    await this.inspect(await this.manifests.read(id), targetPath, force)
  }

  async remove(
    id: string,
    targetPath: string,
    force = false,
    deleteBranch = true,
    guard: RemoveWorktreeOptions & { beforeDelete?: () => Promise<void> } = {}
  ): Promise<RemoveWorktreeResult> {
    const manifest = await this.manifests.read(id)
    return withRepositoryCreationLocks(
      manifest.repositories.map((row) => row.commonDir),
      async () => {
        const rows = await this.inspect(manifest, targetPath, force)
        const identities = new Map(
          await Promise.all(
            rows
              .filter((row) => !manifest.removedRepositories?.includes(row.relativePath))
              .map(
                async (row) =>
                  [row.relativePath, await captureAcceptedCheckoutGuard(row.targetPath)] as const
              )
          )
        )
        guard.signal?.throwIfAborted()
        await guard.beforeDelete?.()
        manifest.state = 'removing'
        manifest.removedRepositories ??= []
        await this.manifests.write(manifest)
        let preservedBranch: RemoveWorktreeResult['preservedBranch']
        for (const row of rows) {
          guard.signal?.throwIfAborted()
          await guard.beforeDelete?.()
          if (manifest.removedRepositories.includes(row.relativePath)) {
            const retained = await removeCreatedBranch(row, deleteBranch)
            if (row.relativePath === '') {
              preservedBranch = retained
            }
            continue
          }
          // Every descendant was checked before mutation; removing it makes the parent's gitlink absent.
          const identity = identities.get(row.relativePath)
          if (!identity) {
            throw new Error('Missing accepted manifest checkout identity')
          }
          await removeManifestCheckout(row, force || rows.length > 1, identity, guard)
          manifest.removedRepositories.push(row.relativePath)
          await this.manifests.write(manifest)
          const retained = await removeCreatedBranch(row, deleteBranch)
          if (row.relativePath === '') {
            preservedBranch = retained
          }
        }
        await this.manifests.remove(id)
        return preservedBranch ? { preservedBranch } : {}
      }
    )
  }
}

async function removeCreatedBranch(
  row: RepositoryCreationRecord,
  deleteBranch: boolean
): Promise<RemoveWorktreeResult['preservedBranch']> {
  const ref = `refs/heads/${row.branch}`
  const refs = await gitRead(row.sourcePath, [
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    ref
  ])
  const head = refs
    .split('\n')
    .find((line) => line.startsWith(`${ref} `))
    ?.slice(ref.length + 1)
  if (!head) {
    return undefined
  }
  const list = await gitRead(row.sourcePath, ['worktree', 'list', '--porcelain'])
  if (
    deleteBranch &&
    row.branchCreated &&
    head === row.headOid &&
    !list.split('\n').includes(`branch ${ref}`)
  ) {
    await gitExecFileAsync(['update-ref', '-d', ref, row.headOid], {
      cwd: row.sourcePath,
      timeout: 30_000
    })
    return undefined
  }
  return { branchName: row.branch, head }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return false
    }
    throw error
  }
}

async function assertNoUnknownRepositories(
  root: string,
  rows: RepositoryCreationRecord[]
): Promise<void> {
  const pending = [root]
  while (pending.length) {
    const directory = pending.pop()!
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        continue
      }
      throw error
    }
    if (
      entries.some((entry) => entry.name.toLowerCase() === '.git') &&
      !rows.some((row) => samePath(row.targetPath, directory))
    ) {
      throw new Error(`Unrecorded nested repository blocks removal: ${directory}`)
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name.toLowerCase() !== '.git') {
        pending.push(join(directory, entry.name))
      }
    }
  }
}

registerCreatorManifestRemover((manifestId, targetPath, force, deleteBranch, options) =>
  new SymmetricWorktreeRemovalPlanner().remove(manifestId, targetPath, force, deleteBranch, options)
)
