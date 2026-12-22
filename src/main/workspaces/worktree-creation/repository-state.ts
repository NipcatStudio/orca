import { getErrorCode } from '../../git/worktrees/worktree-operation-options'
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gitExecFileAsync } from '../../git/command-runner/git-exec-file'
import type { SourceRepositoryState } from './types'

export async function gitRead(cwd: string, args: string[], timeout = 30_000): Promise<string> {
  const { stdout } = await gitExecFileAsync(
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
    {
      cwd,
      timeout,
      maxBuffer: 64 * 1024 * 1024
    }
  )
  return stdout.trimEnd()
}

export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      throw error
    }
    const parent = dirname(resolve(path))
    if (parent === resolve(path)) {
      throw error
    }
    return join(await canonicalPath(parent), relative(parent, resolve(path)))
  }
}

export function samePath(a: string, b: string): boolean {
  return process.platform === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b)
}

export function containsPath(root: string, path: string): boolean {
  const child = relative(root, path)
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`))
}

export async function assertSeparatePaths(source: string, target: string): Promise<void> {
  const [a, b] = await Promise.all([canonicalPath(source), canonicalPath(target)])
  if (containsPath(a, b) || containsPath(b, a)) {
    throw new Error('Creator source and target paths overlap')
  }
}

export async function gitPath(root: string, name: string): Promise<string> {
  return canonicalPath(resolve(root, await gitRead(root, ['rev-parse', '--git-path', name])))
}

export async function hashIndex(path: string): Promise<string | null> {
  try {
    return createHash('sha256')
      .update(await readFile(path))
      .digest('hex')
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return null
    }
    throw error
  }
}

export async function captureRepository(
  sourcePath: string,
  relativePath = ''
): Promise<SourceRepositoryState> {
  const root = await canonicalPath(sourcePath)
  const top = await canonicalPath(await gitRead(root, ['rev-parse', '--show-toplevel']))
  if (!samePath(root, top)) {
    throw new Error(`Not an initialized repository: ${root}`)
  }
  const indexPath = await gitPath(root, 'index')
  return {
    sourcePath: root,
    relativePath,
    indexPath,
    indexHash: await hashIndex(indexPath),
    headOid: await gitRead(root, ['rev-parse', '--verify', 'HEAD']),
    commonDir: await canonicalPath(
      resolve(root, await gitRead(root, ['rev-parse', '--git-common-dir']))
    )
  }
}

export async function captureSourceRepositories(
  root: string,
  skipUninitialized = false
): Promise<SourceRepositoryState[]> {
  const result: SourceRepositoryState[] = []
  const visit = async (path: string, relativePath: string): Promise<void> => {
    if (result.length >= 256) {
      throw new Error('Too many nested repositories')
    }
    const state = await captureRepository(path, relativePath)
    if (result.some((entry) => samePath(entry.sourcePath, state.sourcePath))) {
      throw new Error('Cyclic submodule path')
    }
    result.push(state)
    const entries = (await gitRead(path, ['ls-files', '--stage', '-z'])).split('\0')
    for (const entry of entries) {
      if (!entry.startsWith('160000 ')) {
        continue
      }
      const name = entry.slice(entry.indexOf('\t') + 1)
      const child = resolve(path, name)
      const canonical = await canonicalPath(child)
      if (
        !containsPath(state.sourcePath, canonical) ||
        samePath(state.sourcePath, canonical) ||
        !samePath(child, canonical)
      ) {
        throw new Error('Submodule path escapes source or traverses a link')
      }
      try {
        await lstat(join(child, '.git'))
      } catch (error) {
        if (skipUninitialized && getErrorCode(error) === 'ENOENT') {
          continue
        }
        throw new Error(`Submodule is not initialized: ${child}`)
      }
      await visit(child, relative(root, child))
    }
  }
  await visit(await canonicalPath(root), '')
  return result
}

export async function captureRepositoryRegistrations(
  sources: SourceRepositoryState[]
): Promise<string[]> {
  return Promise.all(
    sources.map(async (source) =>
      JSON.stringify([
        await gitRead(source.sourcePath, ['for-each-ref', '--format=%(refname) %(objectname)']),
        await gitRead(source.sourcePath, ['worktree', 'list', '--porcelain']),
        await hashIndex(join(source.commonDir, 'config'))
      ])
    )
  )
}

export async function assertSourcesUnchanged(sources: SourceRepositoryState[]): Promise<void> {
  for (const source of sources) {
    const after = await captureRepository(source.sourcePath, source.relativePath)
    if (
      after.headOid !== source.headOid ||
      after.indexHash !== source.indexHash ||
      !samePath(after.indexPath, source.indexPath)
    ) {
      throw new Error(`Creator changed source HEAD or index: ${source.sourcePath}`)
    }
  }
}
