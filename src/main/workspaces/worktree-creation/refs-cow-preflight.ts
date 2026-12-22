import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { WorktreeCreatorError } from './creator-selection'
import {
  assertSourcesUnchanged,
  canonicalPath,
  containsPath,
  gitRead,
  samePath
} from './repository-state'
import type { WorktreeCreationPlan } from './types'

export type TrackedCloneFile = {
  sourcePath: string
  targetPath: string
  size: number
  mtimeMs: number
}

export async function preflightRefsCow(plan: WorktreeCreationPlan): Promise<TrackedCloneFile[]> {
  if (plan.materializationMode !== 'checkout-base') {
    throw new WorktreeCreatorError('creator_config_invalid', 'ReFS CoW supports checkout-base only')
  }
  const files: TrackedCloneFile[] = []
  for (const source of plan.sources) {
    const parent = plan.sources.findLast(
      (candidate) => candidate !== source && containsPath(candidate.sourcePath, source.sourcePath)
    )
    const expected = parent
      ? await gitRead(parent.sourcePath, [
          'rev-parse',
          '--verify',
          `HEAD:${relative(parent.sourcePath, source.sourcePath).replaceAll('\\', '/')}`
        ])
      : plan.baseOid
    if (source.headOid !== expected) {
      throw new WorktreeCreatorError(
        'refs_cow_base_mismatch',
        `ReFS CoW source HEAD differs from planned baseline: ${source.sourcePath}`
      )
    }
    const index = await readFile(source.indexPath)
    if (
      index.length < 12 ||
      index.toString('ascii', 0, 4) !== 'DIRC' ||
      ![2, 3, 4].includes(index.readUInt32BE(4))
    ) {
      throw new WorktreeCreatorError(
        'refs_cow_index_unsupported',
        'ReFS CoW requires a full version 2, 3 or 4 index'
      )
    }
    if (await gitRead(source.sourcePath, ['rev-parse', '--shared-index-path'])) {
      throw new WorktreeCreatorError(
        'refs_cow_index_unsupported',
        'Split indexes are not supported'
      )
    }
    const dirty = await gitRead(
      source.sourcePath,
      ['status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=all'],
      2 * 60 * 60_000
    )
    if (dirty) {
      throw new WorktreeCreatorError(
        'refs_cow_source_dirty',
        `Dirty tracked source: ${source.sourcePath}\n${dirty.slice(0, 2048)}`
      )
    }
    try {
      await gitRead(
        source.sourcePath,
        ['diff-index', '--quiet', '--ignore-submodules=all', 'HEAD', '--'],
        2 * 60 * 60_000
      )
    } catch (error) {
      throw new WorktreeCreatorError(
        'refs_cow_source_dirty',
        `Tracked source differs from HEAD: ${source.sourcePath}`,
        String(error)
      )
    }
    const flags = (await gitRead(source.sourcePath, ['ls-files', '-v', '-z']))
      .split('\0')
      .filter(Boolean)
    if (flags.some((entry) => entry[0] !== 'H')) {
      throw new WorktreeCreatorError(
        'refs_cow_index_unsupported',
        'Skip-worktree, assume-unchanged and sparse entries are unsupported'
      )
    }
    const entries = (await gitRead(source.sourcePath, ['ls-files', '-s', '-z']))
      .split('\0')
      .filter(Boolean)
    const gitlinks = new Set<string>()
    for (const entry of entries) {
      const match = /^(\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(entry)
      if (!match || match[3] !== '0') {
        throw new WorktreeCreatorError('refs_cow_index_unsupported', 'Unmerged or malformed index')
      }
      const [, mode, , , name] = match
      if (
        isAbsolute(name) ||
        name
          .split(/[\\/]/)
          .some(
            (part) =>
              !part ||
              part === '..' ||
              part === '.' ||
              part.toLowerCase() === '.git' ||
              part.includes(':')
          )
      ) {
        throw new Error(`Unsafe tracked path: ${name}`)
      }
      const sourcePath = resolve(source.sourcePath, name)
      if (!samePath(sourcePath, await canonicalPath(sourcePath))) {
        throw new Error(`Tracked path traverses a link: ${name}`)
      }
      if (mode === '160000') {
        gitlinks.add(name)
        continue
      }
      if (!['100644', '100755'].includes(mode)) {
        throw new WorktreeCreatorError(
          'refs_cow_index_unsupported',
          `Symlinks and sparse indexes are not supported: ${name}`
        )
      }
      const stat = await lstat(sourcePath)
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Unsupported tracked file: ${name}`)
      }
      files.push({
        sourcePath,
        targetPath: join(plan.targetPath, source.relativePath, name),
        size: stat.size,
        mtimeMs: stat.mtimeMs
      })
    }
    if (entries.some((entry) => entry.endsWith('\t.gitmodules'))) {
      let paths = ''
      try {
        paths = await gitRead(source.sourcePath, [
          'config',
          '-z',
          '--file',
          '.gitmodules',
          '--get-regexp',
          '^submodule\\..*\\.path$'
        ])
      } catch (error) {
        if (
          (typeof error === 'object' && error !== null && 'code' in error
            ? error.code
            : undefined) !== 1
        ) {
          throw error
        }
      }
      for (const value of paths.split('\0').filter(Boolean)) {
        const path = value.slice(value.indexOf('\n') + 1)
        if (!gitlinks.has(path)) {
          throw new Error(`Uninitialized or untracked submodule declaration: ${path}`)
        }
        gitlinks.delete(path)
      }
    }
    if (gitlinks.size) {
      throw new Error('Gitlinks must have matching .gitmodules declarations')
    }
  }
  await assertSourcesUnchanged(plan.sources)
  return files
}

export async function assertCloneFilesUnchanged(files: TrackedCloneFile[]): Promise<void> {
  for (const file of files) {
    const after = await lstat(file.sourcePath)
    if (
      after.size !== file.size ||
      after.mtimeMs !== file.mtimeMs ||
      !after.isFile() ||
      after.isSymbolicLink()
    ) {
      throw new WorktreeCreatorError(
        'source_mutated_during_clone',
        `Source changed during clone: ${file.sourcePath}`
      )
    }
  }
}
