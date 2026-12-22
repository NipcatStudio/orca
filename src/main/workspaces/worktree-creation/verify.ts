import { lstat, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import {
  assertSeparatePaths,
  assertSourcesUnchanged,
  canonicalPath,
  containsPath,
  gitPath,
  gitRead,
  samePath
} from './repository-state'
import type { CreationReceipt, RepositoryCreationRecord, WorktreeCreationPlan } from './types'

export async function verifyDryRunReceipt(
  plan: WorktreeCreationPlan,
  receipt: CreationReceipt
): Promise<void> {
  if (receipt.repositories.length !== plan.sources.length) {
    throw new Error('Dry-run repository manifest does not cover the source tree')
  }
  for (const source of plan.sources) {
    const row = receipt.repositories.find((row) => row.relativePath === source.relativePath)
    if (
      !row ||
      !samePath(row.sourcePath, source.sourcePath) ||
      !samePath(
        row.targetPath,
        await canonicalPath(resolve(plan.targetPath, source.relativePath))
      ) ||
      row.branch !== plan.branch
    ) {
      throw new Error('Dry-run repository identity differs from the plan')
    }
  }
}

export async function verifyCreatedWorktree(
  plan: WorktreeCreationPlan,
  receipt: CreationReceipt
): Promise<RepositoryCreationRecord[]> {
  await assertSeparatePaths(plan.sourcePath, plan.targetPath)
  if (receipt.repositories.length !== plan.sources.length) {
    throw new Error('Creator repository manifest does not cover the source tree')
  }
  const records: RepositoryCreationRecord[] = []
  for (const source of plan.sources) {
    const declared = receipt.repositories.find(
      (record) => record.relativePath === source.relativePath
    )
    if (!declared) {
      throw new Error(`Creator omitted repository: ${source.relativePath}`)
    }
    const target = resolve(plan.targetPath, source.relativePath)
    const canonical = await canonicalPath(target)
    if (
      !samePath(target, canonical) ||
      !samePath(declared.targetPath, canonical) ||
      !samePath(declared.sourcePath, source.sourcePath)
    ) {
      throw new Error('Creator target/source does not match the plan')
    }
    const dotGit = await lstat(join(target, '.git'))
    if (!dotGit.isFile() || dotGit.isSymbolicLink()) {
      throw new Error('Creator target is not a linked worktree')
    }
    const top = await canonicalPath(await gitRead(target, ['rev-parse', '--show-toplevel']))
    const gitDir = await canonicalPath(await gitRead(target, ['rev-parse', '--absolute-git-dir']))
    const commonDir = await canonicalPath(
      resolve(target, await gitRead(target, ['rev-parse', '--git-common-dir']))
    )
    if (
      !samePath(top, canonical) ||
      !samePath(commonDir, source.commonDir) ||
      !samePath(dirname(gitDir), join(commonDir, 'worktrees'))
    ) {
      throw new Error('Creator produced an unrelated repository or invalid gitdir')
    }
    const indexPath = await gitPath(target, 'index')
    if (samePath(indexPath, source.indexPath)) {
      throw new Error('Creator shares source index')
    }
    const [sourceIndex, targetIndex] = await Promise.all([
      stat(source.indexPath).catch(() => null),
      stat(indexPath).catch(() => null)
    ])
    if (
      sourceIndex &&
      targetIndex &&
      sourceIndex.ino !== 0 &&
      sourceIndex.ino === targetIndex.ino &&
      sourceIndex.dev === targetIndex.dev
    ) {
      throw new Error('Creator hardlinked the source index')
    }
    const headOid = await gitRead(target, ['rev-parse', '--verify', 'HEAD'])
    const parent = records.findLast((record) => containsPath(record.targetPath, target))
    const expectedHead =
      plan.materializationMode === 'checkout-base'
        ? parent
          ? await gitRead(parent.targetPath, [
              'rev-parse',
              '--verify',
              `HEAD:${relative(parent.targetPath, target).split('\\').join('/')}`
            ])
          : plan.baseOid
        : source.headOid
    const branch = await gitRead(target, ['symbolic-ref', '--short', 'HEAD'])
    if (headOid !== expectedHead || branch !== plan.branch || declared.branch !== branch) {
      throw new Error('Creator branch or HEAD differs from the plan')
    }
    const registered = await gitRead(source.sourcePath, ['worktree', 'list', '--porcelain'])
    // The per-worktree backlink is independent of the creator's output and path quoting.
    const backlink = await import('node:fs/promises').then(({ readFile }) =>
      readFile(join(gitDir, 'gitdir'), 'utf8')
    )
    if (
      !samePath(backlink.trim(), join(target, '.git')) ||
      !registered.includes(`HEAD ${headOid}`)
    ) {
      throw new Error('Creator did not register target')
    }
    records.push({
      relativePath: source.relativePath,
      sourcePath: source.sourcePath,
      targetPath: canonical,
      branch,
      branchCreated: !plan.reuseExistingBranch || source.relativePath !== '',
      gitDir,
      commonDir,
      headOid
    })
  }
  await assertSourcesUnchanged(plan.sources)
  return records
}
