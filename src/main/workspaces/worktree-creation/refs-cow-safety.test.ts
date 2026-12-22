import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { git, repo } from './creation-test-repositories'
import { assertCloneFilesUnchanged, preflightRefsCow } from './refs-cow-preflight'
import { captureSourceRepositories, gitRead } from './repository-state'
import { rollbackRefsCow } from './refs-cow-rollback'
import { verifyCreatedWorktree } from './verify'
import { assertCreatorExecutionHost } from './creator-selection'
import type { WorktreeCreationPlan } from './types'
import { installRealWorkerThreadChildProcesses } from '../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'

installRealWorkerThreadChildProcesses()

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
})
async function setup(): Promise<WorktreeCreationPlan> {
  const root = await mkdtemp(join(tmpdir(), 'orca-refs-safety-'))
  roots.push(root)
  const sourcePath = join(root, 'source')
  await repo(sourcePath)
  git(sourcePath, ['config', 'core.autocrlf', 'false'])
  git(sourcePath, ['update-index', '--refresh'])
  return {
    operationId: randomUUID(),
    sourcePath,
    targetPath: join(root, 'target'),
    strategy: 'windows-refs-cow',
    branch: 'created',
    baseRef: 'HEAD',
    baseOid: git(sourcePath, ['rev-parse', 'HEAD']),
    reuseExistingBranch: false,
    materializationMode: 'checkout-base',
    dryRun: false,
    sources: await captureSourceRepositories(sourcePath)
  }
}
describe('ReFS preflight without a ReFS volume', () => {
  it.each(['dirty', 'staged', 'base', 'split', 'skip', 'assume', 'snapshot'])(
    'rejects %s before materializing',
    async (behavior) => {
      const plan = await setup()
      if (behavior === 'dirty' || behavior === 'staged') {
        await writeFile(join(plan.sourcePath, 'tracked.txt'), 'changed')
        if (behavior === 'staged') {
          git(plan.sourcePath, ['add', '.'])
        }
      }
      if (behavior === 'base') {
        plan.baseOid = '0'.repeat(40)
      }
      if (behavior === 'split') {
        git(plan.sourcePath, ['update-index', '--split-index'])
      }
      if (behavior === 'skip') {
        git(plan.sourcePath, ['update-index', '--skip-worktree', 'tracked.txt'])
      }
      if (behavior === 'assume') {
        git(plan.sourcePath, ['update-index', '--assume-unchanged', 'tracked.txt'])
      }
      if (behavior === 'snapshot') {
        plan.materializationMode = 'snapshot-source'
      }
      plan.sources = await captureSourceRepositories(plan.sourcePath)
      await expect(preflightRefsCow(plan)).rejects.toThrow()
    }
  )
  it('excludes untracked generated output and detects source changes after enumeration', async () => {
    const plan = await setup()
    await writeFile(join(plan.sourcePath, 'generated.bin'), 'untracked')
    const files = await preflightRefsCow(plan)
    expect(files).toHaveLength(1)
    await writeFile(files[0].sourcePath, 'changed during cloning')
    await expect(assertCloneFilesUnchanged(files)).rejects.toMatchObject({
      code: 'source_mutated_during_clone'
    })
  })
  it('rejects explicit ReFS on SSH and WSL execution owners', () => {
    expect(() => assertCreatorExecutionHost({ mode: 'windows-refs-cow' })).toThrow(/native/)
  })
  it('rolls back a proven clean owned registration and its created branch', async () => {
    const plan = await setup()
    git(plan.sourcePath, ['worktree', 'add', '-b', plan.branch, plan.targetPath])
    const source = plan.sources[0]
    const rows = await verifyCreatedWorktree(plan, {
      protocolVersion: 1,
      repositories: [
        {
          relativePath: '',
          sourcePath: source.sourcePath,
          targetPath: plan.targetPath,
          branch: plan.branch,
          branchCreated: true,
          headOid: source.headOid,
          commonDir: source.commonDir,
          gitDir: await gitRead(plan.targetPath, ['rev-parse', '--absolute-git-dir'])
        }
      ]
    })
    let journalWrites = 0
    await rollbackRefsCow(plan, rows, async () => {
      journalWrites++
    })
    expect(journalWrites).toBe(1)
    expect(git(plan.sourcePath, ['branch', '--list', plan.branch])).toBe('')
    expect(
      git(plan.sourcePath, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)
    ).toHaveLength(1)
    expect(await readFile(join(plan.sourcePath, 'tracked.txt'), 'utf8')).toBe('content\n')
  })
})
