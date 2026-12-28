import { constants, type BigIntStats } from 'node:fs'
import { lstat, realpath, open } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path'
import type { HandlerContext } from '../dispatch/dispatch'
import { getRequiredWorktreeSelector } from '../workspace-selection/workspace-selector'
import type { RuntimeWorktreeRecord } from '../../shared/worktree/catalog/runtime-worktree-contracts'
import { invalid, option } from './inputs'

// Keep the diff exclusions and direct file checks on the same list.
const denied = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_ed25519',
  '.git',
  '.ssh',
  '.aws',
  '.npmrc',
  '.netrc',
  '.git-credentials'
]
export const exclusions = denied
  .flatMap((name) => [`**/${name}`, `**/${name}/**`])
  .map((glob) => `:(exclude,icase,glob)${glob}`)

function sensitive(segment: string) {
  const lower = segment.toLowerCase()
  return denied.some((name) =>
    name.startsWith('*')
      ? lower.endsWith(name.slice(1))
      : name.endsWith('*')
        ? lower.startsWith(name.slice(0, -1))
        : lower === name
  )
}

export function checkedRelative(name: string) {
  const parts = name.split(/[\\/]/)
  if (
    win32.isAbsolute(name) ||
    parts.some(
      (part) =>
        !part ||
        /[. ]$|:|\p{Cc}/u.test(part) ||
        sensitive(part) ||
        /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)
    )
  ) {
    invalid('Unsafe evidence path')
  }
  return parts.join('/')
}

export async function rootPath(ctx: HandlerContext) {
  if (ctx.client.isRemote) {
    invalid('Evidence requires a local checkout')
  }
  const selector = option(ctx.flags, 'worktree') ?? invalid('Missing --worktree')
  rejectShare(selector)
  let path: string
  if (!isAbsolute(selector) && selector.split(/[\\/]/).includes('..')) {
    invalid('Relative worktree paths cannot leave the caller directory')
  }
  if (
    isAbsolute(selector) ||
    selector === '.' ||
    (!selector.includes(':') && /[\\/]/.test(selector))
  ) {
    path = resolve(ctx.cwd, selector)
  } else {
    const worktree = await getRequiredWorktreeSelector(ctx.flags, 'worktree', ctx.cwd, ctx.client)
    const { result } = await ctx.client.call<{ worktree: RuntimeWorktreeRecord }>('worktree.show', {
      worktree,
      matchFolderWorkspaces: true
    })
    if (result.worktree.hostId !== 'local' || result.worktree.runtimeOwnerEnvironmentId) {
      invalid('Unverified local worktree')
    }
    path = result.worktree.path
  }
  return localRoot(path)
}

function rejectShare(path: string) {
  if (/^[\\/]{2}/.test(path)) {
    invalid('Expected a local path')
  }
}

export async function localRoot(path: string) {
  if (!isAbsolute(path)) {
    invalid('Expected an absolute path')
  }
  rejectShare(path)
  const canonical = await realpath(path)
  rejectShare(canonical)
  return canonical
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
}

async function snapshot(root: string, rel: string) {
  const parents: BigIntStats[] = []
  let path = root
  for (const part of rel.split('/')) {
    const directory = await lstat(path, { bigint: true })
    if (!directory.isDirectory() || directory.isSymbolicLink()) {
      invalid('Evidence cannot follow links')
    }
    parents.push(directory)
    path = resolve(path, part)
  }
  const stat = await lstat(path, { bigint: true })
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.ino === 0n) {
    invalid('Expected a regular file without hard links')
  }
  const canonical = await localRoot(path)
  const resolved = relative(root, canonical)
  if (
    isAbsolute(resolved) ||
    resolved === '..' ||
    resolved.startsWith(`..${sep}`) ||
    relative(path, canonical)
  ) {
    invalid('Outside worktree or redirected path')
  }
  checkedRelative(resolved)
  return { canonical, stat, parents }
}

export async function localFile(root: string, name: string, allowAbsolute = false) {
  rejectShare(name)
  const rel = checkedRelative(allowAbsolute && isAbsolute(name) ? relative(root, name) : name)
  const before = await snapshot(root, rel)
  const flags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const file = await open(before.canonical, flags)
  try {
    // Bind the opened handle's file ID to the re-resolved path and every original parent.
    const actual = await file.stat({ bigint: true })
    const after = await snapshot(root, rel)
    if (
      !actual.isFile() ||
      actual.nlink !== 1n ||
      !sameFile(actual, before.stat) ||
      !sameFile(actual, after.stat) ||
      before.canonical !== after.canonical ||
      before.parents.some((dir, i) => !sameFile(dir, after.parents[i])) ||
      (process.platform === 'linux' &&
        (await realpath(`/proc/self/fd/${file.fd}`)) !== after.canonical)
    ) {
      invalid('File changed during open')
    }
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}
