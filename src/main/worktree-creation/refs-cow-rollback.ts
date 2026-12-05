import { captureAcceptedCheckoutGuard } from '../workspaces/removal/worktree-removal-gitdir-identity'
import { removeManifestCheckout } from './manifest-checkout-removal'
import { getErrorCode } from '../git/worktrees/worktree-operation-options'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { assertNoIndexLocks } from './lock'
import { assertSeparatePaths, canonicalPath, gitRead, samePath } from './repository-state'
import type { RepositoryCreationRecord, WorktreeCreationPlan } from './types'

export async function rollbackRefsCow(
  plan: WorktreeCreationPlan,
  records: RepositoryCreationRecord[],
  journal: (records: RepositoryCreationRecord[]) => Promise<void>
): Promise<void> {
  for (const row of [...records].toReversed()) {
    const source = plan.sources.find((entry) => entry.relativePath === row.relativePath)
    const target = resolve(plan.targetPath, row.relativePath)
    if (
      !source ||
      !samePath(target, row.targetPath) ||
      !samePath(source.sourcePath, row.sourcePath) ||
      !samePath(source.commonDir, row.commonDir)
    ) {
      throw new Error(`Rollback identity mismatch: ${target}`)
    }
    await assertSeparatePaths(source.sourcePath, target)
    const gitDir = await canonicalPath(await gitRead(target, ['rev-parse', '--absolute-git-dir']))
    if (
      !samePath(await canonicalPath(target), target) ||
      !samePath(gitDir, row.gitDir) ||
      !samePath(dirname(gitDir), join(row.commonDir, 'worktrees')) ||
      !samePath((await readFile(join(gitDir, 'gitdir'), 'utf8')).trim(), join(target, '.git'))
    ) {
      throw new Error(`Rollback gitdir mismatch: ${target}`)
    }
    await assertNoIndexLocks([{ sourcePath: source.sourcePath }, { sourcePath: target }])
    try {
      await lstat(join(gitDir, 'locked'))
      throw new Error(`Rollback worktree locked: ${target}`)
    } catch (error) {
      if (getErrorCode(error) !== 'ENOENT') {
        throw error
      }
    }
    if (
      await gitRead(target, [
        'status',
        '--porcelain=v1',
        '--untracked-files=all',
        '--ignore-submodules=none'
      ])
    ) {
      throw new Error(`Rollback stopped at non-clean worktree: ${target}`)
    }
    if (
      (await gitRead(target, ['rev-parse', 'HEAD'])) !== row.headOid ||
      (await gitRead(target, ['symbolic-ref', '--short', 'HEAD'])) !== row.branch
    ) {
      throw new Error(`Rollback HEAD changed: ${target}`)
    }
    await removeManifestCheckout(row, false, await captureAcceptedCheckoutGuard(target), {})
    records.splice(records.indexOf(row), 1)
    await journal(records)
    const refs = await gitRead(row.sourcePath, ['worktree', 'list', '--porcelain'])
    if (row.branchCreated && !refs.split('\n').includes(`branch refs/heads/${row.branch}`)) {
      await gitExecFileAsync(['update-ref', '-d', `refs/heads/${row.branch}`, row.headOid], {
        cwd: row.sourcePath,
        timeout: 30_000
      })
    }
  }
}
