import { copyFile, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitExecFileAsync } from '../../git/command-runner/git-exec-file'
import { WorktreeCreatorError } from './creator-selection'
import { assertNoIndexLocks } from './lock'
import {
  assertSourcesUnchanged,
  canonicalPath,
  gitPath,
  gitRead,
  hashIndex
} from './repository-state'
import { assertCloneFilesUnchanged, preflightRefsCow } from './refs-cow-preflight'
import {
  probeRefsVolume,
  requireRefsVolume,
  runRefsHelper,
  type CloneResult
} from './refs-cow-helper'
import type {
  RepositoryCreationRecord,
  WorktreeCreationPlan,
  WorktreeCreationStrategy
} from './types'

export class WindowsRefsCowWorktreeCreationStrategy implements WorktreeCreationStrategy {
  constructor(private readonly journal: (rows: RepositoryCreationRecord[]) => Promise<void>) {}

  async create(
    plan: WorktreeCreationPlan,
    context: Parameters<WorktreeCreationStrategy['create']>[1]
  ) {
    if (process.platform !== 'win32') {
      throw new WorktreeCreatorError('creator_host_unsupported', 'ReFS CoW requires native Windows')
    }
    context.signal?.throwIfAborted()
    const probe = await probeRefsVolume(plan.sourcePath, plan.targetPath, context.signal)
    requireRefsVolume(probe)
    const files = await preflightRefsCow(plan)
    const repositories: RepositoryCreationRecord[] = []
    context.onProgress?.({
      operationId: plan.operationId,
      stage: 'preflight',
      files: files.length,
      bytes: files.reduce((total, file) => total + file.size, 0)
    })
    if (plan.dryRun) {
      return {
        protocolVersion: 1 as const,
        repositories: plan.sources.map((source) => ({
          ...source,
          targetPath: join(plan.targetPath, source.relativePath),
          branch: plan.branch,
          branchCreated: !plan.reuseExistingBranch || source.relativePath !== '',
          gitDir: ''
        }))
      }
    }
    const directory = await mkdtemp(join(tmpdir(), 'orca-refs-files-'))
    try {
      for (const source of plan.sources) {
        context.signal?.throwIfAborted()
        await assertSourcesUnchanged(plan.sources)
        await assertNoIndexLocks(plan.sources)
        const targetPath = join(plan.targetPath, source.relativePath)
        const branchCreated = !plan.reuseExistingBranch || source.relativePath !== ''
        await gitExecFileAsync(
          [
            '--no-optional-locks',
            '-c',
            'core.fsmonitor=false',
            '-c',
            'core.hooksPath=NUL',
            'worktree',
            'add',
            '--no-checkout',
            ...(branchCreated ? ['-b', plan.branch] : []),
            targetPath,
            branchCreated ? source.headOid : plan.branch
          ],
          { cwd: source.sourcePath, timeout: 180_000 }
        )
        repositories.push({
          relativePath: source.relativePath,
          sourcePath: source.sourcePath,
          targetPath,
          branch: plan.branch,
          branchCreated,
          gitDir: await canonicalPath(
            await gitRead(targetPath, ['rev-parse', '--absolute-git-dir'])
          ),
          commonDir: source.commonDir,
          headOid: source.headOid
        })
        await this.journal([...repositories])
      }
      const fileListPath = join(directory, 'files.ndjson')
      const list = await open(fileListPath, 'wx', 0o600)
      try {
        for (const file of files) {
          await list.write(`${JSON.stringify(file)}\n`)
        }
      } finally {
        await list.close()
      }
      const clone = await runRefsHelper<CloneResult>(
        'clone',
        { fileListPath, totalFiles: files.length, clusterSizeBytes: probe.clusterSizeBytes },
        {
          signal: context.signal,
          onProgress: (event) =>
            context.onProgress?.({
              operationId: plan.operationId,
              stage: 'cloning',
              files: Number(event.completedFiles),
              bytes: Number(event.logicalBytes)
            })
        }
      )
      if (clone.completedFiles !== files.length) {
        throw new Error('ReFS helper did not clone every tracked file')
      }
      await assertCloneFilesUnchanged(files)
      await assertSourcesUnchanged(plan.sources)
      for (const source of plan.sources) {
        context.signal?.throwIfAborted()
        const index = await gitPath(join(plan.targetPath, source.relativePath), 'index')
        await copyFile(source.indexPath, index, 1)
        if ((await hashIndex(index)) !== source.indexHash) {
          throw new Error('Copied index differs from source')
        }
      }
      await assertSourcesUnchanged(plan.sources)
      return { protocolVersion: 1 as const, repositories }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
}
