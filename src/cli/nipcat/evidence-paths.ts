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
  if (!isAbsolute(path) || (process.platform === 'win32' && path.startsWith('\\\\'))) {
    invalid('Expected a local path')
  }
  return realpath(path)
}

export async function localFile(root: string, name: string, allowAbsolute = false) {
  const rel = checkedRelative(allowAbsolute && isAbsolute(name) ? relative(root, name) : name)
  let path = root
  for (const part of rel.split('/')) {
    path = resolve(path, part)
    const info = await lstat(path)
    if (info.isSymbolicLink()) {
      invalid('Evidence cannot follow links')
    }
  }
  const canonical = await realpath(path)
  const resolved = relative(root, canonical)
  if (isAbsolute(resolved) || resolved === '..' || resolved.startsWith(`..${sep}`)) {
    invalid('Outside worktree')
  }
  checkedRelative(resolved)
  const stat = await lstat(canonical)
  if (!stat.isFile() || stat.nlink !== 1) {
    invalid('Expected a regular file without hard links')
  }
  const file = await open(canonical, 'r')
  try {
    const actual = await file.stat()
    if (
      stat.dev !== actual.dev ||
      stat.ino !== actual.ino ||
      actual.nlink !== 1 ||
      !actual.isFile()
    ) {
      invalid('File changed during open')
    }
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}
