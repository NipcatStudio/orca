import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { devNull } from 'node:os'
import { realpath, lstat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { invalid } from './inputs'
import { checkedRelative, exclusions, localFile } from './evidence-paths'

const execute = promisify(execFile)
type Git = (args: string[], input?: Buffer) => Promise<string>

export async function openGit(root: string): Promise<Git> {
  const meta = await lstat(join(root, '.git'))
  if (!meta.isFile() && !meta.isDirectory()) {
    invalid('Expected a Git worktree root')
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  const options = [
    '--no-optional-locks',
    '--no-pager',
    '-C',
    root,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.untrackedCache=false',
    '-c',
    `core.hooksPath=${devNull}`,
    '-c',
    'maintenance.auto=false',
    '-c',
    'gc.auto=0'
  ]
  const git: Git = async (args, input) => {
    try {
      const running = execute('git', [...options, ...args], {
        shell: false,
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: '',
          GIT_NO_REPLACE_OBJECTS: '1'
        }
      })
      if (input) {
        running.child.stdin?.on('error', () => running.child.kill()).end(input)
      }
      return (await running).stdout
    } catch {
      return invalid(`Cannot read Git evidence for ${args[0]}`)
    }
  }
  const top = (await git(['rev-parse', '--show-toplevel'])).trimEnd()
  if (relative(root, await realpath(top))) {
    invalid('Expected the Git worktree root')
  }
  return git
}

export async function revision(git: Git, ref: string) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*(?:[\^~]\d*)*$/.test(ref) || ref.includes('..')) {
    invalid('Invalid revision')
  }
  const sha = (await git(['rev-parse', '--verify', `${ref}^{commit}`])).trim()
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
    invalid('Expected a commit')
  }
  return sha
}

export async function diff(git: Git, range: string) {
  const match = /^([^:]+?)(\.{2,3})([^:]+)$/.exec(range)
  if (!match) {
    invalid('Expected A..B or A...B')
  }
  const [left, right] = await Promise.all([revision(git, match[1]), revision(git, match[3])])
  return git([
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--no-renames',
    '--submodule=short',
    '--ignore-submodules=dirty',
    left + match[2] + right,
    '--',
    '.',
    ...exclusions
  ])
}

export async function committedFile(git: Git, sha: string, path: string) {
  const entry = await git(['ls-tree', '-z', sha, '--', `:(literal)${checkedRelative(path)}`])
  const oid = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1]
  if (!oid) {
    invalid('Expected a regular file at the requested revision')
  }
  return git(['cat-file', 'blob', oid])
}

async function porcelain(git: Git) {
  // Even status can otherwise run a configured clean filter on a changed file.
  const keys = await git(['config', '--null', '--name-only', '--list'])
  const filters = keys.split('\0').filter((k) => /^filter\..*\.(clean|process|required)$/is.test(k))
  const overrides = filters.flatMap((k) => {
    if (!/^filter\.[\w.-]+\.(clean|process|required)$/i.test(k)) {
      invalid('Unsupported Git filter')
    }
    return ['-c', k + (/\.required$/i.test(k) ? '=false' : '=')]
  })
  const rows = (
    await git([
      ...overrides,
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignore-submodules=dirty'
    ])
  ).split('\0')
  let staged = 0,
    unstaged = 0,
    untracked = 0
  for (const row of rows) {
    if (!row) {
      continue
    }
    if (row.startsWith('??')) {
      untracked++
    } else {
      if (row[0] !== ' ') {
        staged++
      }
      if (row[1] !== ' ') {
        unstaged++
      }
    }
  }
  return { staged, unstaged, untracked }
}

async function modules(root: string, git: Git) {
  const file = await localFile(root, '.gitmodules').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    throw error
  })
  if (!file) {
    return []
  }
  // Feed the checked descriptor's bytes to Git so it cannot reopen a swapped symlink.
  const input = await file.readFile().finally(() => file.close())
  const config = await git(['config', '--no-includes', '--file', '-', '--null', '--list'], input)
  return config.split('\0').flatMap((row) => {
    const match = /^submodule\..+\.path\n(.+)$/i.exec(row)
    return match ? [match[1]] : []
  })
}

export async function status(root: string, git: Git) {
  const [counts, branch, head, tree, index, configured] = await Promise.all([
    porcelain(git),
    git(['rev-parse', '--abbrev-ref', 'HEAD']),
    revision(git, 'HEAD'),
    git(['ls-tree', '-rz', 'HEAD']),
    git(['ls-files', '--stage', '-z']),
    modules(root, git)
  ])
  const links = new Map<string, { head?: string; index?: string[]; configured?: true }>()
  for (const row of tree.split('\0')) {
    const match = /^160000 commit ([0-9a-f]+)\t(.+)$/s.exec(row)
    if (match) {
      links.set(match[2], { head: match[1] })
    }
  }
  for (const row of index.split('\0')) {
    const match = /^160000 ([0-9a-f]+) \d\t(.+)$/s.exec(row)
    if (match) {
      const entry = links.get(match[2]) ?? {}
      ;(entry.index ??= []).push(match[1])
      links.set(match[2], entry)
    }
  }
  for (const path of configured) {
    links.set(path, { ...links.get(path), configured: true })
  }
  return {
    ...counts,
    branch: branch.trim(),
    head,
    submodules: Array.from(links, ([path, summary]) => ({ path, ...summary }))
  }
}
