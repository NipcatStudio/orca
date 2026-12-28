import { devNull } from 'node:os'
import { lstat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { invalid } from './inputs'
import { checkedRelative, exclusions, localFile, localRoot } from './evidence-paths'

import { gitRunner, rows, sample, type Git } from './git-stream'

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
  const git = gitRunner(options, {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_REPLACE_OBJECTS: '1'
  })
  const top = (await git(['rev-parse', '--show-toplevel'])).trimEnd()
  if (relative(root, await localRoot(top))) {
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

export async function diff(git: Git, range: string, limit: number) {
  const match = /^([^:]+?)(\.{2,3})([^:]+)$/.exec(range)
  if (!match) {
    invalid('Expected A..B or A...B')
  }
  const [left, right] = await Promise.all([revision(git, match[1]), revision(git, match[3])])
  return sample(
    git,
    [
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
    ],
    limit
  )
}

export async function committedFile(
  git: Git,
  sha: string,
  path: string,
  limit: number,
  first: number,
  last: number
) {
  const entry = await git(['ls-tree', '-z', sha, '--', `:(literal)${checkedRelative(path)}`])
  const oid = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1]
  if (!oid) {
    invalid('Expected a regular file at the requested revision')
  }
  return sample(git, ['cat-file', 'blob', oid], limit, first, last)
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
  let staged = 0,
    unstaged = 0,
    untracked = 0
  await rows(
    git,
    [
      ...overrides,
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--ignore-submodules=dirty'
    ],
    (row) => {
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
  )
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
    return { paths: [] }
  }
  try {
    const limit = 256 * 1024
    const input = Buffer.alloc(limit + 1)
    let used = 0
    while (used < input.length) {
      const { bytesRead } = await file.read(input, used, input.length - used, used)
      if (!bytesRead) {
        break
      }
      used += bytesRead
    }
    if (used > limit) {
      return { paths: [], gitmodulesTruncated: true }
    }
    const config = await git(['config', '--no-includes', '--file', '-', '--null', '--list'], {
      input: input.subarray(0, used)
    })
    return {
      paths: config.split('\0').flatMap((row) => {
        const match = /^submodule\..+\.path\n(.+)$/i.exec(row)
        return match ? [match[1]] : []
      })
    }
  } finally {
    await file.close()
  }
}

export async function status(root: string, git: Git) {
  const [counts, branch, head, configured] = await Promise.all([
    porcelain(git),
    git(['rev-parse', '--abbrev-ref', 'HEAD']),
    revision(git, 'HEAD'),
    modules(root, git)
  ])
  const links = new Map<string, { head?: string; index?: string[]; configured?: true }>()
  let retained = 0
  let submodulesTruncated = false
  function entry(path: string) {
    const current = links.get(path)
    if (current) {
      return current
    }
    // Bound retained keys even if the entire index consists of gitlinks.
    retained += Buffer.byteLength(path) + 256
    const value: { head?: string; index?: string[]; configured?: true } = {}
    if (retained <= 512 * 1024) {
      links.set(path, value)
    } else {
      submodulesTruncated = true
    }
    return value
  }
  await rows(git, ['ls-tree', '-rz', head], (row) => {
    const match = /^160000 commit ([0-9a-f]+)\t(.+)$/s.exec(row)
    if (match) {
      entry(match[2]).head = match[1]
    }
  })
  await rows(git, ['ls-files', '--stage', '-z'], (row) => {
    const match = /^160000 ([0-9a-f]+) \d\t(.+)$/s.exec(row)
    if (match) {
      ;(entry(match[2]).index ??= []).push(match[1])
    }
  })
  for (const path of configured.paths) {
    entry(path).configured = true
  }
  return {
    ...counts,
    branch: branch.trim(),
    head,
    gitmodulesTruncated: configured.gitmodulesTruncated,
    submodulesTruncated: submodulesTruncated || undefined,
    submodules: Array.from(links, ([path, summary]) => ({ path, ...summary }))
  }
}
