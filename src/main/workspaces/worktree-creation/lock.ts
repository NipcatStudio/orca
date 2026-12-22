import { getErrorCode } from '../../git/worktrees/worktree-operation-options'
import { lstat } from 'node:fs/promises'
import { canonicalPath, gitPath } from './repository-state'
import type { SourceRepositoryState } from './types'

const pending = new Map<string, Promise<void>>()

export async function withRepositoryCreationLocks<T>(
  commonDirs: string[],
  run: () => Promise<T>
): Promise<T> {
  const keys = [
    ...new Set(
      await Promise.all(
        commonDirs.map(async (path) => {
          const canonical = await canonicalPath(path)
          return process.platform === 'win32' ? canonical.toLowerCase() : canonical
        })
      )
    )
  ].sort()
  const releases: (() => void)[] = []
  try {
    for (const key of keys) {
      const prior = pending.get(key) ?? Promise.resolve()
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const tail = prior.then(() => gate)
      pending.set(key, tail)
      await prior
      releases.push(() => {
        release()
        if (pending.get(key) === tail) {
          pending.delete(key)
        }
      })
    }
    return await run()
  } finally {
    releases.toReversed().forEach((release) => release())
  }
}

export async function assertNoIndexLocks(
  sources: Pick<SourceRepositoryState, 'sourcePath'>[]
): Promise<void> {
  for (const source of sources) {
    const lock = await gitPath(source.sourcePath, 'index.lock')
    try {
      await lstat(lock)
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') {
        continue
      }
      throw error
    }
    throw new Error(`Active index.lock: ${lock}`)
  }
}
